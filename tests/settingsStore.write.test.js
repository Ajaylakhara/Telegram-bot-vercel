"use strict";
// STEP 4: the write side of settingsStore (createFirestoreStore) against a fake Firestore
// that has set({merge}) and runTransaction but NO update().

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeWritableDb } = require("./fakeDb");
const { createFirestoreStore, normalizeSettings, ALERT_INTERVAL_MS } = require("../routing/lib/settingsStore");

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;

test("first-ever write on a MISSING document creates it with a nested merge", async () => {
  const { db, stats, doc } = makeWritableDb(); // no document at all
  assert.equal(doc(), undefined);
  await createFirestoreStore(db).markFailure(2, "403", NOW);
  assert.deepEqual(doc(), { keys: { "2": { exhaustedAt: NOW, lastError: "403" } } });
  assert.equal(stats.writes, 1);
  assert.equal(stats.sets[0].merge, true, "must be set(..., {merge:true}), never update()");
  assert.equal(stats.reads, 0, "a mark is a blind write: no read");
  assert.equal(stats.transactions, 0);
  // the written document is valid settings
  assert.equal(normalizeSettings(doc()).keys["2"].exhaustedAt, NOW);
  assert.equal(normalizeSettings(doc()).keys["2"].lastError, "403");
});

test("a mark leaves every other field and the other keys' marks alone", async () => {
  const { db, doc } = makeWritableDb({
    data: { keyMode: "2", failover: false, alertsOn: false, keys: { "1": { exhaustedAt: 5, lastError: "403" }, "2": { lastOkAt: 77 } } },
  });
  await createFirestoreStore(db).markFailure(2, "401", NOW);
  const d = doc();
  assert.equal(d.keyMode, "2");
  assert.equal(d.failover, false);
  assert.equal(d.alertsOn, false);
  assert.deepEqual(d.keys["1"], { exhaustedAt: 5, lastError: "403" });
  assert.deepEqual(d.keys["2"], { lastOkAt: 77, exhaustedAt: NOW, lastError: "401" }, "lastOkAt survives the mark");
});

test("markFailure only accepts slots 1-3 and codes 403 / 401", async () => {
  const { db, stats } = makeWritableDb();
  const store = createFirestoreStore(db);
  await assert.rejects(store.markFailure(9, "403", NOW), /invalid key slot/);
  await assert.rejects(store.markFailure(1, "500", NOW), /unexpected failure code/);
  await assert.rejects(store.markFailure(1, "429", NOW), /unexpected failure code/);
  assert.equal(stats.writes, 0);
});

test("clearMark on a marked key clears it and sets lastOkAt; works on a missing document too", async () => {
  const marked = makeWritableDb({ data: { keys: { "1": { exhaustedAt: NOW - 1000, lastError: "403" } } } });
  await createFirestoreStore(marked.db).clearMark(1, NOW);
  assert.deepEqual(marked.doc().keys["1"], { exhaustedAt: null, lastError: null, lastOkAt: NOW });

  const missing = makeWritableDb();
  await createFirestoreStore(missing.db).clearMark(3, NOW);
  assert.deepEqual(missing.doc(), { keys: { "3": { exhaustedAt: null, lastError: null, lastOkAt: NOW } } });
});

test("claimAlert: first claim wins and writes; a second inside the hour aborts without writing", async () => {
  const { db, stats, doc } = makeWritableDb(); // missing document
  const store = createFirestoreStore(db);
  assert.equal(await store.claimAlert("lastAlertAt", NOW), true);
  assert.equal(doc().lastAlertAt, NOW);
  assert.equal(stats.transactions, 1);
  assert.equal(stats.txReads, 1);
  assert.equal(stats.txWrites, 1);

  assert.equal(await store.claimAlert("lastAlertAt", NOW + 59 * MIN), false, "inside the hour");
  assert.equal(stats.transactions, 2);
  assert.equal(stats.txWrites, 1, "the aborted transaction wrote nothing");
  assert.equal(doc().lastAlertAt, NOW);

  assert.equal(await store.claimAlert("lastAlertAt", NOW + 60 * MIN), true, "exactly one hour later it is free again");
  assert.equal(doc().lastAlertAt, NOW + 60 * MIN);
  assert.equal(ALERT_INTERVAL_MS, 60 * MIN);
});

test("claimAlert: the per-key and the critical alert have independent hourly slots", async () => {
  const { db, doc } = makeWritableDb();
  const store = createFirestoreStore(db);
  assert.equal(await store.claimAlert("lastAlertAt", NOW), true);
  assert.equal(await store.claimAlert("lastCriticalAlertAt", NOW + MIN), true);
  assert.equal(await store.claimAlert("lastCriticalAlertAt", NOW + 2 * MIN), false);
  assert.equal(doc().lastAlertAt, NOW);
  assert.equal(doc().lastCriticalAlertAt, NOW + MIN);
});

test("claimAlert: an existing recent alert in the document makes the transaction abort", async () => {
  const { db, stats } = makeWritableDb({ data: { lastAlertAt: NOW - 10 * MIN } });
  assert.equal(await createFirestoreStore(db).claimAlert("lastAlertAt", NOW), false);
  assert.equal(stats.txWrites, 0);
});

test("claimAlert: two parallel claims produce exactly one winner", async () => {
  const { db, stats } = makeWritableDb();
  const store = createFirestoreStore(db);
  const results = await Promise.all([store.claimAlert("lastAlertAt", NOW), store.claimAlert("lastAlertAt", NOW + 5)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(stats.txWrites, 1);
});

test("claimAlert rejects unknown fields (the store can only touch its own fields)", async () => {
  const { db, stats } = makeWritableDb();
  await assert.rejects(createFirestoreStore(db).claimAlert("keyMode", NOW), /invalid alert field/);
  assert.equal(stats.transactions, 0);
});

test("the database is resolved lazily: no database means the call rejects, nothing is touched", async () => {
  await assert.rejects(createFirestoreStore(null).markFailure(1, "403", NOW), /Firestore not available/);
  await assert.rejects(createFirestoreStore(() => null).claimAlert("lastAlertAt", NOW), /Firestore not available/);
  let resolved = 0;
  const { db } = makeWritableDb();
  const store = createFirestoreStore(() => { resolved += 1; return db; });
  assert.equal(resolved, 0, "creating the store must not resolve the database");
  await store.markFailure(1, "403", NOW);
  assert.equal(resolved, 1);
});

test("write failures reject (the key session is what swallows them)", async () => {
  const boom = makeWritableDb({ failSet: new Error("UNAVAILABLE") });
  await assert.rejects(createFirestoreStore(boom.db).markFailure(1, "403", NOW), /UNAVAILABLE/);
  const txBoom = makeWritableDb({ failTransaction: new Error("ABORTED") });
  await assert.rejects(createFirestoreStore(txBoom.db).claimAlert("lastAlertAt", NOW), /ABORTED/);
});

test("nothing the store writes can contain an API key value", async () => {
  const { db, doc } = makeWritableDb();
  const store = createFirestoreStore(db);
  await store.markFailure(1, "403", NOW);
  await store.clearMark(1, NOW);
  await store.claimAlert("lastAlertAt", NOW);
  assert.ok(!JSON.stringify(doc()).toLowerCase().includes("key\":\""), "no string-valued key field");
  assert.deepEqual(Object.keys(doc()).sort(), ["keys", "lastAlertAt"]);
});
