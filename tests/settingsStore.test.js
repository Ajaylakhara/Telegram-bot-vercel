"use strict";
// STEP 3: routing/lib/settingsStore.js. Read-only, fail-open, 1.5 s timeout.
// Uses a fake Firestore handle; firebase.js (and the real .env) is never loaded.

const test = require("node:test");
const assert = require("node:assert/strict");
const { captureConsole } = require("./stubFetch");
const { makeFakeDb } = require("./fakeDb");
const {
  SETTINGS_TIMEOUT_MS,
  defaultSettings,
  normalizeSettings,
  getSettings,
} = require("../routing/lib/settingsStore");

const quiet = (fn) => captureConsole(fn).then((r) => r.result);

test("the timeout is 1.5 s", () => {
  assert.equal(SETTINGS_TIMEOUT_MS, 1500);
});

// CHANGED IN STEP 7: the schema gains pausedAt (null by default), the time the bot was paused.
test("defaults match the agreed schema and are a fresh object each call", () => {
  const d = defaultSettings();
  assert.deepEqual(d, {
    keyMode: "auto",
    failover: true,
    paused: false,
    pausedAt: null,
    alertsOn: true,
    tiers: { structured: true, upcitemdb: true, scraperPage: true, direct: true },
    keys: {
      "1": { exhaustedAt: null, lastError: null, lastOkAt: null },
      "2": { exhaustedAt: null, lastError: null, lastOkAt: null },
      "3": { exhaustedAt: null, lastError: null, lastOkAt: null },
    },
    lastAlertAt: null,
    lastCriticalAlertAt: null,
    lastTestAt: null,
    updatedBy: null,
    updatedAt: null,
  });
  d.tiers.structured = false;
  d.keys["1"].exhaustedAt = 5;
  assert.equal(defaultSettings().tiers.structured, true, "mutating one result must not leak into the next");
  assert.equal(defaultSettings().keys["1"].exhaustedAt, null);
});

test("document absent: defaults, exactly one read of botSettings/global, no write method used", async () => {
  const { db, stats } = makeFakeDb(); // data undefined => exists:false
  const s = await getSettings({ db });
  assert.deepEqual(s, defaultSettings());
  assert.equal(stats.reads, 1);
  assert.deepEqual(stats.paths, ["botSettings/global"]);
});

test("hand-edited document is merged over the defaults", async () => {
  const { db } = makeFakeDb({
    data: {
      keyMode: "2",
      failover: false,
      tiers: { structured: false },
      keys: { "1": { exhaustedAt: 1700000000000, lastError: "403" } },
      updatedBy: 12345,
    },
  });
  const s = await getSettings({ db });
  assert.equal(s.keyMode, "2");
  assert.equal(s.failover, false);
  assert.equal(s.paused, false, "unset fields keep their defaults");
  assert.deepEqual(s.tiers, { structured: false, upcitemdb: true, scraperPage: true, direct: true });
  assert.deepEqual(s.keys["1"], { exhaustedAt: 1700000000000, lastError: "403", lastOkAt: null });
  assert.deepEqual(s.keys["2"], defaultSettings().keys["2"]);
  assert.equal(s.updatedBy, 12345);
});

test("keyMode typed as a number is accepted; unknown values fall back to auto", () => {
  assert.equal(normalizeSettings({ keyMode: 2 }).keyMode, "2");
  assert.equal(normalizeSettings({ keyMode: "3" }).keyMode, "3");
  for (const bad of ["7", 0, 4, "AUTO", "", null, undefined, {}, []]) {
    assert.equal(normalizeSettings({ keyMode: bad }).keyMode, "auto", `keyMode ${JSON.stringify(bad)}`);
  }
});

test("wrong types fall back per field instead of breaking everything", () => {
  const s = normalizeSettings({
    failover: "yes",
    paused: 1,
    alertsOn: null,
    tiers: "all",
    keys: { "9": { exhaustedAt: 5 }, "1": { exhaustedAt: "soon", lastError: 403, lastOkAt: -4 }, "2": "bad" },
    lastAlertAt: "x",
    updatedAt: NaN,
    updatedBy: {},
  });
  const d = defaultSettings();
  assert.equal(s.failover, true);
  assert.equal(s.paused, false);
  assert.equal(s.alertsOn, true);
  assert.deepEqual(s.tiers, d.tiers);
  assert.deepEqual(s.keys["1"], d.keys["1"]);
  assert.deepEqual(s.keys["2"], d.keys["2"]);
  assert.equal(s.keys["9"], undefined, "unknown key slots are dropped");
  assert.equal(s.lastAlertAt, null);
  assert.equal(s.updatedAt, null);
  assert.equal(s.updatedBy, null);
});

test("non-object documents give the defaults", () => {
  for (const raw of [null, undefined, "x", 5, [], true]) {
    assert.deepEqual(normalizeSettings(raw), defaultSettings());
  }
});

test("Firestore Timestamp-like and Date values are converted to milliseconds", () => {
  const s = normalizeSettings({
    keys: { "1": { exhaustedAt: { toMillis: () => 1700000000000 }, lastOkAt: new Date(1700000001000) } },
  });
  assert.equal(s.keys["1"].exhaustedAt, 1700000000000);
  assert.equal(s.keys["1"].lastOkAt, 1700000001000);
});

test("Firestore read rejects: defaults, no throw", async () => {
  const { db, stats } = makeFakeDb({ error: new Error("PERMISSION_DENIED") });
  const s = await quiet(() => getSettings({ db }));
  assert.deepEqual(s, defaultSettings());
  assert.equal(stats.reads, 1);
});

test("Firestore handle throws synchronously: defaults, no throw", async () => {
  const { db } = makeFakeDb({ throwSync: new Error("client is terminated") });
  assert.deepEqual(await quiet(() => getSettings({ db })), defaultSettings());
});

test("Firestore not available (db null): defaults and zero reads", async () => {
  assert.deepEqual(await quiet(() => getSettings({ db: null })), defaultSettings());
});

test("read slower than the timeout: defaults, returned at about 1.5 s (real timing)", async () => {
  const { db, stats } = makeFakeDb({ data: { keyMode: "2" }, delayMs: 2500 });
  const started = Date.now();
  const s = await quiet(() => getSettings({ db })); // default timeout
  const elapsed = Date.now() - started;
  assert.equal(s.keyMode, "auto", "a late answer must be ignored, not half-applied");
  assert.ok(elapsed >= 1400 && elapsed < 2200, `returned after ${elapsed} ms, expected about 1500`);
  assert.equal(stats.reads, 1);
});

test("custom timeoutMs is honoured; a fast read is not cut short", async () => {
  const slow = makeFakeDb({ data: { keyMode: "3" }, delayMs: 300 });
  assert.equal((await quiet(() => getSettings({ db: slow.db, timeoutMs: 50 }))).keyMode, "auto");
  const fast = makeFakeDb({ data: { keyMode: "3" }, delayMs: 20 });
  assert.equal((await getSettings({ db: fast.db, timeoutMs: 500 })).keyMode, "3");
});

test("no API key value can be stored: the schema has no field for one", () => {
  const s = normalizeSettings({ keyMode: "2", apiKey: "fakekey_should_not_survive", key: "x", keys: { "1": { key: "fakekey_nope" } } });
  assert.ok(!JSON.stringify(s).includes("fakekey_"), "unknown fields are dropped");
});
