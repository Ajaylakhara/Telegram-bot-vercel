"use strict";
// Global bot settings, stored in Firestore at botSettings/global.
//
// READS (getSettings): fail open. If the document is missing, malformed, slow or
// Firestore is down, the caller gets the defaults, so a settings problem can never
// stop scraping.
//
// WRITES (createFirestoreStore): only three small operations, all of them idempotent
// and none of them able to hold up a scrape (the key session collects them and awaits
// them in flush()). The document may not exist yet, so writes use set(..., {merge:true})
// with nested objects and NEVER update(), which fails on a missing document.
//
// API key VALUES are never stored here. keyMode only says which env-var slot to use.

const SETTINGS_COLLECTION = "botSettings";
const SETTINGS_DOC_ID = "global";
const SETTINGS_TIMEOUT_MS = 1500;
// The /settings menu reads STRICTLY (see getSettingsStrict). A person is waiting on a button,
// not a scrape budget, so it may wait a little longer than the fail-open read.
const STRICT_TIMEOUT_MS = 3000;

// One alert per kind per hour (enforced by a transaction, see claimAlert).
const ALERT_INTERVAL_MS = 60 * 60 * 1000;
const ALERT_FIELDS = ["lastAlertAt", "lastCriticalAlertAt"];

// One "Test scraper" run per minute for the whole bot (enforced by a transaction, see claimTest).
const TEST_INTERVAL_MS = 60 * 1000;

const KEY_IDS = ["1", "2", "3"];
const KEY_MODES = ["auto", ...KEY_IDS];
const TIER_NAMES = ["structured", "upcitemdb", "scraperPage", "direct"];

/** A fresh defaults object on every call (callers may keep or freeze it). */
function defaultSettings() {
  const keys = {};
  for (const id of KEY_IDS) keys[id] = { exhaustedAt: null, lastError: null, lastOkAt: null };
  const tiers = {};
  for (const t of TIER_NAMES) tiers[t] = true;
  return {
    keyMode: "auto",
    failover: true,
    paused: false,
    pausedAt: null,
    alertsOn: true,
    tiers,
    keys,
    lastAlertAt: null,
    lastCriticalAlertAt: null,
    lastTestAt: null,
    updatedBy: null,
    updatedAt: null,
  };
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const bool = (v, dflt) => (typeof v === "boolean" ? v : dflt);

/** Number of ms from a number, Date or Firestore Timestamp; otherwise null. */
function toMillis(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (v && typeof v.toMillis === "function") {
    try {
      const n = v.toMillis();
      return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
    } catch (_) { return null; }
  }
  return null;
}

/**
 * Merges raw document data over the defaults, keeping only well-formed values.
 * A hand-edited document with a wrong type or unknown value falls back to the default
 * for that one field instead of breaking everything.
 */
function normalizeSettings(raw) {
  const out = defaultSettings();
  if (!isPlainObject(raw)) return out;

  const mode = typeof raw.keyMode === "number" ? String(raw.keyMode) : raw.keyMode;
  if (KEY_MODES.includes(mode)) out.keyMode = mode;

  out.failover = bool(raw.failover, out.failover);
  out.paused = bool(raw.paused, out.paused);
  out.pausedAt = toMillis(raw.pausedAt); // when the bot was paused (ms); null when unknown or not paused
  out.alertsOn = bool(raw.alertsOn, out.alertsOn);

  if (isPlainObject(raw.tiers)) {
    for (const t of TIER_NAMES) out.tiers[t] = bool(raw.tiers[t], out.tiers[t]);
  }

  if (isPlainObject(raw.keys)) {
    for (const id of KEY_IDS) {
      const k = raw.keys[id];
      if (!isPlainObject(k)) continue;
      out.keys[id] = {
        exhaustedAt: toMillis(k.exhaustedAt),
        lastError: typeof k.lastError === "string" && k.lastError ? k.lastError.slice(0, 40) : null,
        lastOkAt: toMillis(k.lastOkAt),
      };
    }
  }

  out.lastAlertAt = toMillis(raw.lastAlertAt);
  out.lastCriticalAlertAt = toMillis(raw.lastCriticalAlertAt);
  out.lastTestAt = toMillis(raw.lastTestAt);
  out.updatedAt = toMillis(raw.updatedAt);
  if (typeof raw.updatedBy === "string" || typeof raw.updatedBy === "number") out.updatedBy = raw.updatedBy;
  return out;
}

/** Resolves the Firestore handle lazily, so tests and pure callers never load firebase.js. */
function defaultDb() {
  const { db, isFirebaseReady } = require("./firebase");
  return isFirebaseReady ? db : null;
}

/**
 * Reads botSettings/global with ONE Firestore read.
 * Never throws and never waits longer than `timeoutMs`: on a missing doc, an error, a
 * timeout or an unavailable Firestore it returns the defaults.
 *
 * @param {object}  [opts]
 * @param {object|null} [opts.db]  Firestore-like handle (tests). Omit to use the real one.
 * @param {number}  [opts.timeoutMs]
 */
async function getSettings(opts = {}) {
  const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : SETTINGS_TIMEOUT_MS;
  let timer = null;
  try {
    const db = "db" in opts ? opts.db : defaultDb();
    if (!db) {
      console.warn("[settings] Firestore not available, using default settings");
      return defaultSettings();
    }

    const read = db.collection(SETTINGS_COLLECTION).doc(SETTINGS_DOC_ID).get();
    read.catch(() => {}); // a read that loses the race must not become an unhandled rejection
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`settings read timed out after ${timeoutMs} ms`)), timeoutMs);
    });

    const snap = await Promise.race([read, timeout]);
    if (!snap || !snap.exists) return defaultSettings();
    return normalizeSettings(snap.data());
  } catch (e) {
    console.warn(`[settings] Could not read settings, using defaults: ${e && e.message}`);
    return defaultSettings();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * STRICT read for the /settings menu. Same single read of botSettings/global as getSettings,
 * but it never hides a problem: if Firestore is unavailable, the read fails or it takes
 * longer than `timeoutMs`, it REJECTS, so the menu can say so and write nothing. Showing
 * defaults there would let an admin "change" a setting on top of a state they never saw.
 * A document that does not exist yet is NOT an error: it means first use, so defaults.
 *
 * @param {object}  [opts]
 * @param {object|null} [opts.db]  Firestore-like handle (tests). Omit to use the real one.
 * @param {number}  [opts.timeoutMs]
 */
async function getSettingsStrict(opts = {}) {
  const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : STRICT_TIMEOUT_MS;
  let timer = null;
  try {
    const db = "db" in opts ? opts.db : defaultDb();
    if (!db) throw new Error("Firestore not available");

    const read = db.collection(SETTINGS_COLLECTION).doc(SETTINGS_DOC_ID).get();
    read.catch(() => {}); // a read that loses the race must not become an unhandled rejection
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`settings read timed out after ${timeoutMs} ms`)), timeoutMs);
    });

    const snap = await Promise.race([read, timeout]);
    if (!snap || !snap.exists) return defaultSettings();
    return normalizeSettings(snap.data());
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The write side. `dbOrGetter` is a Firestore handle, or a function returning one (resolved
 * at write time, so firebase.js is only loaded when a write really happens). Omit it to
 * use the real database.
 *
 * Every method returns a promise that rejects on failure; the caller (the key session)
 * catches it, so a write problem can never reach a scrape.
 *
 *   markFailure(id, code, now)      key `id` got HTTP `code` ("403" exhausted / "401" invalid)
 *   clearMark(id, now)              a marked key worked again: clear the mark, set lastOkAt
 *   claimAlert(field, now, every)   true when this caller won the right to send the alert
 *   claimTest(now, every)           { claimed, lastAt }: the right to run the scraper test; the ONLY
 *                                   writer of lastTestAt (a transaction, like claimAlert)
 *   saveSettings(patch, userId, now) the /settings menu: ONLY keyMode, failover, alertsOn and the
 *                                   pause pair, plus updatedBy and updatedAt. paused/pausedAt are
 *                                   accepted only together: {paused:true, pausedAt:<ms>} or
 *                                   {paused:false, pausedAt:null}. Never marks, never anything else
 *                                   (not tiers, keys, lastTestAt or the alert timestamps).
 */
function createFirestoreStore(dbOrGetter = defaultDb) {
  const getDb = typeof dbOrGetter === "function" ? dbOrGetter : () => dbOrGetter;
  const docRef = () => {
    const db = getDb();
    if (!db) throw new Error("Firestore not available");
    return { db, ref: db.collection(SETTINGS_COLLECTION).doc(SETTINGS_DOC_ID) };
  };
  const slot = (id) => {
    const s = String(id);
    if (!KEY_IDS.includes(s)) throw new Error(`invalid key slot: ${s}`);
    return s;
  };

  return {
    async markFailure(id, code, now) {
      const c = String(code);
      if (c !== "403" && c !== "401") throw new Error(`unexpected failure code: ${c}`);
      const { ref } = docRef();
      // Nested object + merge:true creates the document if it does not exist and leaves
      // every other field (and the other keys' marks) alone.
      await ref.set({ keys: { [slot(id)]: { exhaustedAt: now, lastError: c } } }, { merge: true });
    },

    async clearMark(id, now) {
      const { ref } = docRef();
      await ref.set({ keys: { [slot(id)]: { exhaustedAt: null, lastError: null, lastOkAt: now } } }, { merge: true });
    },

    async saveSettings(patch, userId, now) {
      if (!patch || typeof patch !== "object") throw new Error("invalid settings patch");
      const out = {};
      for (const [k, v] of Object.entries(patch)) {
        if (k === "keyMode" && KEY_MODES.includes(v)) out.keyMode = v;
        else if (k === "failover" && typeof v === "boolean") out.failover = v;
        else if (k === "alertsOn" && typeof v === "boolean") out.alertsOn = v;
        else if (k === "paused" && typeof v === "boolean") out.paused = v;
        else if (k === "pausedAt" && (v === null || (typeof v === "number" && Number.isFinite(v) && v > 0))) out.pausedAt = v;
        else throw new Error(`setting not allowed from the menu: ${k}`);
      }
      if (!Object.keys(out).length) throw new Error("empty settings patch");
      // paused and pausedAt travel together, and only in these two shapes, so the document can
      // never say "paused" without a time, or carry an old time after resuming:
      //   ON  -> { paused: true,  pausedAt: <ms> }      OFF -> { paused: false, pausedAt: null }
      if ("paused" in out || "pausedAt" in out) {
        const okOn = out.paused === true && typeof out.pausedAt === "number";
        const okOff = out.paused === false && out.pausedAt === null;
        if (!okOn && !okOff) throw new Error("paused and pausedAt must be written together");
      }
      if (typeof userId !== "number" || !Number.isFinite(userId)) throw new Error("invalid updatedBy");
      const { ref } = docRef();
      await ref.set({ ...out, updatedBy: userId, updatedAt: now }, { merge: true });
    },

    async claimAlert(field, now, everyMs = ALERT_INTERVAL_MS) {
      if (!ALERT_FIELDS.includes(field)) throw new Error(`invalid alert field: ${field}`);
      const { db, ref } = docRef();
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const last = snap && snap.exists ? toMillis((snap.data() || {})[field]) : null;
        if (last !== null && now - last < everyMs) return false; // someone alerted inside the hour
        tx.set(ref, { [field]: now }, { merge: true });
        return true;
      });
    },

    /**
     * The cooldown for the "Test scraper" button, global and race-safe: the read and the write
     * of lastTestAt happen in ONE transaction, so of two admins pressing at once exactly one
     * wins. Resolves { claimed: true, lastAt } or { claimed: false, lastAt } (lastAt = the
     * previous run, for the "ran X s ago" message). A lastTestAt more than one window in the
     * FUTURE (a bad clock or a hand edit) is ignored, so it can never lock the button.
     */
    async claimTest(now, everyMs = TEST_INTERVAL_MS) {
      const { db, ref } = docRef();
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const last = snap && snap.exists ? toMillis((snap.data() || {}).lastTestAt) : null;
        const elapsed = last === null ? null : now - last;
        if (elapsed !== null && elapsed > -everyMs && elapsed < everyMs) return { claimed: false, lastAt: last };
        tx.set(ref, { lastTestAt: now }, { merge: true });
        return { claimed: true, lastAt: last };
      });
    },
  };
}

module.exports = {
  SETTINGS_COLLECTION,
  SETTINGS_DOC_ID,
  SETTINGS_TIMEOUT_MS,
  STRICT_TIMEOUT_MS,
  ALERT_INTERVAL_MS,
  ALERT_FIELDS,
  TEST_INTERVAL_MS,
  KEY_IDS,
  KEY_MODES,
  TIER_NAMES,
  defaultSettings,
  normalizeSettings,
  getSettings,
  getSettingsStrict,
  createFirestoreStore,
};
