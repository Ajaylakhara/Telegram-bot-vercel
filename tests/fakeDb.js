"use strict";
// Test helper (not a test file): a Firestore-like handle for settingsStore tests.
//
// The doc object only has get(). set/update/delete/create do not exist, so any code
// that tried to WRITE through it would throw a TypeError and fail the test.

/**
 * @param {object} [o]
 * @param {object} [o.data]      document fields; omit for "document does not exist"
 * @param {Error}  [o.error]     get() rejects with this
 * @param {Error}  [o.throwSync] collection() throws synchronously with this
 * @param {number} [o.delayMs]   get() resolves after this many ms (timer is unref'd)
 * @returns {{ db: object, stats: { reads: number, paths: string[] } }}
 */
function makeFakeDb(o = {}) {
  const stats = { reads: 0, paths: [] };
  const db = {
    collection(name) {
      if (o.throwSync) throw o.throwSync;
      return {
        doc(id) {
          return {
            get() {
              stats.reads += 1;
              stats.paths.push(`${name}/${id}`);
              if (o.error) return Promise.reject(o.error);
              const snap = { exists: o.data !== undefined, data: () => o.data };
              if (!o.delayMs) return Promise.resolve(snap);
              return new Promise((resolve) => {
                const t = setTimeout(() => resolve(snap), o.delayMs);
                if (t.unref) t.unref();
              });
            },
          };
        },
      };
    },
  };
  return { db, stats };
}

// ---------------------------------------------------------------------------------------
// Writable fake (Step 4): an in-memory botSettings/global with the two write shapes the bot
// uses, set(data, {merge:true}) and runTransaction. It deliberately has NO update(),
// create() or delete(): update() fails on a missing document in real Firestore, so any
// code that used it would throw here too.
//
// Transactions run one at a time (like Firestore retrying a contended transaction), so two
// parallel claims see each other's committed result.
// ---------------------------------------------------------------------------------------

const DOC_PATH = "botSettings/global";
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** merge:true semantics: nested objects merge field by field, everything else is replaced. */
function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : clone(v);
  return out;
}

/**
 * @param {object} [o]
 * @param {object} [o.data]          initial document; omit for a MISSING document
 * @param {Error}  [o.failSet]       set() rejects with this
 * @param {Error}  [o.failTransaction] runTransaction() rejects with this
 * @param {number} [o.setDelayMs]    set() lands this many ms later (timer unref'd)
 * @param {boolean}[o.hangSet]       set() never settles
 * @returns {{ db, stats, doc: () => object|undefined }}
 *   stats: reads (doc.get), writes (doc.set), transactions, txReads, txWrites, sets[], txSets[]
 */
function makeWritableDb(o = {}) {
  const docs = new Map();
  if (o.data !== undefined) docs.set(DOC_PATH, clone(o.data));
  const stats = { reads: 0, writes: 0, transactions: 0, txReads: 0, txWrites: 0, sets: [], txSets: [] };

  const snap = (path) => {
    const d = docs.get(path);
    return { exists: d !== undefined, data: () => clone(d) };
  };
  const apply = (path, data, opts) =>
    docs.set(path, opts && opts.merge ? deepMerge(docs.get(path) || {}, data) : clone(data));

  const makeRef = (path) => ({
    path,
    get() {
      stats.reads += 1;
      return Promise.resolve(snap(path));
    },
    set(data, opts) {
      stats.writes += 1;
      stats.sets.push({ path, data: clone(data), merge: !!(opts && opts.merge) });
      if (o.failSet) return Promise.reject(o.failSet);
      if (o.hangSet) return new Promise(() => {});
      if (o.setDelayMs) {
        return new Promise((resolve) => {
          const t = setTimeout(() => { apply(path, data, opts); resolve(); }, o.setDelayMs);
          if (t.unref) t.unref();
        });
      }
      apply(path, data, opts);
      return Promise.resolve();
    },
  });

  let chain = Promise.resolve();
  const db = {
    collection: (name) => ({ doc: (id) => makeRef(`${name}/${id}`) }),
    runTransaction(fn) {
      stats.transactions += 1;
      const run = chain.then(async () => {
        if (o.failTransaction) throw o.failTransaction;
        const buffered = [];
        const tx = {
          get(ref) {
            stats.txReads += 1;
            return Promise.resolve(snap(ref.path));
          },
          set(ref, data, opts) {
            buffered.push({ path: ref.path, data, opts });
            stats.txWrites += 1;
            stats.txSets.push({ path: ref.path, data: clone(data), merge: !!(opts && opts.merge) });
            return tx;
          },
        };
        const result = await fn(tx);
        for (const w of buffered) apply(w.path, w.data, w.opts); // commit only if fn did not throw
        return result;
      });
      chain = run.catch(() => {});
      return run;
    },
  };

  return { db, stats, doc: () => clone(docs.get(DOC_PATH)) };
}

module.exports = { makeFakeDb, makeWritableDb };
