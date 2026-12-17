"use strict";
// STEP 5: the STRICT read used by the /settings menu, and the menu's save method.

const test = require("node:test");
const assert = require("node:assert/strict");
const { captureConsole } = require("./stubFetch");
const { makeFakeDb, makeWritableDb } = require("./fakeDb");
const store = require("../routing/lib/settingsStore");

test("strict timeout is 3 s and longer than the fail-open read", () => {
  assert.equal(store.STRICT_TIMEOUT_MS, 3000);
  assert.ok(store.STRICT_TIMEOUT_MS > store.SETTINGS_TIMEOUT_MS);
});

test("strict read: existing document is normalised like the fail-open read, with exactly one read", async () => {
  const { db, stats } = makeFakeDb({ data: { keyMode: "2", failover: false, bogus: 1 } });
  const s = await store.getSettingsStrict({ db });
  assert.equal(s.keyMode, "2");
  assert.equal(s.failover, false);
  assert.equal(s.paused, false);
  assert.ok(!("bogus" in s));
  assert.equal(stats.reads, 1);
  assert.deepEqual(stats.paths, ["botSettings/global"]);
});

test("strict read: a MISSING document is not an error (first use): defaults", async () => {
  const { db } = makeFakeDb();
  assert.deepEqual(await store.getSettingsStrict({ db }), store.defaultSettings());
});

test("strict read REJECTS when the read fails (the fail-open read would return defaults)", async () => {
  const { db } = makeFakeDb({ error: new Error("UNAVAILABLE") });
  await assert.rejects(() => store.getSettingsStrict({ db }), /UNAVAILABLE/);
  const { result: open } = await captureConsole(() => store.getSettings({ db }));
  assert.deepEqual(open, store.defaultSettings(), "contrast: getSettings still fails open");
});

test("strict read REJECTS on a synchronous Firestore error", async () => {
  const { db } = makeFakeDb({ throwSync: new Error("boom") });
  await assert.rejects(() => store.getSettingsStrict({ db }), /boom/);
});

test("strict read REJECTS when Firestore is not available", async () => {
  await assert.rejects(() => store.getSettingsStrict({ db: null }), /not available/);
});

test("strict read REJECTS when the read is slower than the timeout, even if the late doc would be fine", async () => {
  const { db } = makeFakeDb({ data: { keyMode: "3" }, delayMs: 300 });
  const t0 = Date.now();
  await assert.rejects(() => store.getSettingsStrict({ db, timeoutMs: 40 }), /timed out/);
  assert.ok(Date.now() - t0 < 250, "gave up at about the timeout, not when the read finished");
});

test("strict read: a fast read is not cut short by a custom timeout", async () => {
  const { db } = makeFakeDb({ data: { keyMode: "1" }, delayMs: 10 });
  assert.equal((await store.getSettingsStrict({ db, timeoutMs: 500 })).keyMode, "1");
});

test("strict read never writes", async () => {
  const w = makeWritableDb({ data: { keyMode: "2" } });
  await store.getSettingsStrict({ db: w.db });
  assert.equal(w.stats.writes + w.stats.transactions, 0);
});

// ---- saveSettings (the menu's only write) ----

test("saveSettings: keyMode or failover plus updatedBy/updatedAt, merge:true, on a MISSING document too", async () => {
  const w = makeWritableDb();
  const s = store.createFirestoreStore(w.db);
  await s.saveSettings({ keyMode: "2" }, 111, 5000);
  assert.deepEqual(w.doc(), { keyMode: "2", updatedBy: 111, updatedAt: 5000 });
  await s.saveSettings({ failover: false }, 222, 6000);
  assert.deepEqual(w.doc(), { keyMode: "2", failover: false, updatedBy: 222, updatedAt: 6000 });
  assert.equal(w.stats.sets.every((x) => x.merge), true);
  assert.equal(w.stats.transactions, 0);
});

test("saveSettings leaves marks, alerts and every other field alone", async () => {
  const w = makeWritableDb({ data: { keys: { "1": { exhaustedAt: 1, lastError: "403" } }, alertsOn: false, lastAlertAt: 9, tiers: { direct: false } } });
  await store.createFirestoreStore(w.db).saveSettings({ keyMode: "3" }, 7, 8);
  const d = w.doc();
  assert.deepEqual(d.keys["1"], { exhaustedAt: 1, lastError: "403" });
  assert.equal(d.alertsOn, false);
  assert.equal(d.lastAlertAt, 9);
  assert.deepEqual(d.tiers, { direct: false });
});

// CHANGED IN STEP 6: alertsOn (boolean) is now an allowed field, so it moved out of this refusal list
// and into the accepted tests below. Still refused: paused, tiers, keys, lastTestAt and the rest.
test("saveSettings refuses anything else: other fields, bad values, bad user ids, empty patches", async () => {
  const w = makeWritableDb();
  const s = store.createFirestoreStore(w.db);
  const bad = [
    [{ paused: true }, 1], [{ paused: false }, 1], [{ lastTestAt: 5 }, 1], [{ alertsOn: "no" }, 1], [{ alertsOn: 0 }, 1], [{ alertsOn: null }, 1], [{ alertsOn: undefined }, 1], [{ keys: { "1": { exhaustedAt: null } } }, 1], [{ tiers: {} }, 1],
    [{ lastAlertAt: 1 }, 1], [{ updatedBy: 5 }, 1], [{ keyMode: "4" }, 1], [{ keyMode: 1 }, 1], [{ failover: "yes" }, 1],
    [{ keyMode: "2", paused: true }, 1], [{ alertsOn: false, paused: true }, 1], [{ alertsOn: false, tiers: { direct: false } }, 1], [{ alertsOn: false, keys: {} }, 1], [{}, 1], [null, 1], ["x", 1], [{ keyMode: "2" }, "111"], [{ keyMode: "2" }, NaN], [{ keyMode: "2" }, undefined],
  ];
  for (const [patch, user] of bad) await assert.rejects(() => s.saveSettings(patch, user, 1), Error, JSON.stringify(patch));
  assert.equal(w.stats.writes, 0);
});

test("saveSettings rejects on a write failure and with no database (the menu turns that into an alert)", async () => {
  const w = makeWritableDb({ failSet: new Error("PERMISSION_DENIED") });
  await assert.rejects(() => store.createFirestoreStore(w.db).saveSettings({ failover: true }, 1, 1), /PERMISSION_DENIED/);
  await assert.rejects(() => store.createFirestoreStore(() => null).saveSettings({ failover: true }, 1, 1), /not available/);
});
