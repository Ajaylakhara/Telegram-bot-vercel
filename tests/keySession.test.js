"use strict";
// STEP 3: createKeySession / resolveKey. Settings are read ONCE per session; the key is
// chosen by the Auto rule or the pin; tiers and paused are only snapshotted.

const test = require("node:test");
const assert = require("node:assert/strict");
const { captureConsole, FAKE_KEY: K1, FAKE_KEY_2: K2, FAKE_KEY_3: K3, ALL_FAKE_KEYS } = require("./stubFetch");
const { makeFakeDb } = require("./fakeDb");
const { getSettings, defaultSettings } = require("../routing/lib/settingsStore");
const { EXHAUSTED_TTL_MS, isExhausted, resolveKey, createKeySession } = require("../routing/lib/scraperKeys");

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

const env = (keys) => ({
  ...(keys[0] ? { SCRAPER_API_KEY: keys[0] } : {}),
  ...(keys[1] ? { SCRAPER_API_KEY_2: keys[1] } : {}),
  ...(keys[2] ? { SCRAPER_API_KEY_3: keys[2] } : {}),
});

/** Builds a session whose settings go through the REAL getSettings, backed by a fake doc. */
async function sessionFor({ keys, data, dbOpts = {}, timeoutMs }) {
  const { db, stats } = makeFakeDb({ data, ...dbOpts });
  const { result: session, logs } = await captureConsole(() =>
    createKeySession({ env: env(keys), now: () => NOW, readSettings: () => getSettings({ db, timeoutMs }) })
  );
  return { session, stats, logs };
}

const idOf = (session) => (session.current() ? session.current().id : null);

test("EXHAUSTED_TTL_MS is 6 hours", () => {
  assert.equal(EXHAUSTED_TTL_MS, 6 * HOUR);
});

// ---------- document absent ----------

test("doc absent + only SCRAPER_API_KEY: key 1, defaults everywhere", async () => {
  const { session, stats } = await sessionFor({ keys: [K1] });
  assert.deepEqual(session.current(), { id: 1, key: K1 });
  assert.equal(session.keyMode, "auto");
  assert.equal(session.paused, false);
  assert.deepEqual({ ...session.tiers }, defaultSettings().tiers);
  assert.equal(stats.reads, 1);
});

test("doc absent + only SCRAPER_API_KEY_2: key 2 is used (deliberate change from Steps 1-2)", async () => {
  const { session } = await sessionFor({ keys: [null, K2] });
  assert.deepEqual(session.current(), { id: 2, key: K2 });
});

test("doc absent + keys 1, 2 and 3: Auto takes the lowest id", async () => {
  const { session } = await sessionFor({ keys: [K1, K2, K3] });
  assert.equal(idOf(session), 1);
});

test("doc absent + no keys configured: current() is null", async () => {
  const { session } = await sessionFor({ keys: [] });
  assert.equal(session.current(), null);
  assert.equal(session.reason, "no-keys-configured");
});

// ---------- hand-edited keyMode ----------

test("hand-edited keyMode pins a configured key", async () => {
  assert.equal(idOf((await sessionFor({ keys: [K1, K2, K3], data: { keyMode: "2" } })).session), 2);
  assert.equal(idOf((await sessionFor({ keys: [K1, K2, K3], data: { keyMode: "3" } })).session), 3);
  assert.equal(idOf((await sessionFor({ keys: [K1, K2, K3], data: { keyMode: "1" } })).session), 1);
  assert.equal(idOf((await sessionFor({ keys: [K1, K2, K3], data: { keyMode: 2 } })).session), 2, "number typed by hand");
});

test("keyMode auto explicitly set behaves like the default", async () => {
  assert.equal(idOf((await sessionFor({ keys: [K1, K2], data: { keyMode: "auto" } })).session), 1);
});

test("invalid keyMode in the doc falls back to Auto", async () => {
  assert.equal(idOf((await sessionFor({ keys: [K1, K2], data: { keyMode: "banana" } })).session), 1);
});

// ---------- pinned key not configured ----------

// CHANGED IN STEP 4 (tests 18-20). Step 3 always fell back to the lowest usable key when the
// pinned key was not configured. Now that depends on the failover setting (default ON):
//   failover ON  -> unchanged: lowest usable key
//   failover OFF -> NEW: null, i.e. no ScraperAPI call, the fallback tiers are used
// The original assertions are kept as the failover-ON half of each test.

test("pinned key not configured: failover ON uses the lowest usable key; failover OFF uses none", async () => {
  const on = await sessionFor({ keys: [K1, null, K3], data: { keyMode: "2" } });
  assert.equal(idOf(on.session), 1);
  assert.equal(on.session.reason, "pinned-not-configured");

  const off = await sessionFor({ keys: [K1, null, K3], data: { keyMode: "2", failover: false } });
  assert.equal(off.session.current(), null, "failover OFF: do not quietly use another key");
  assert.equal(off.session.reason, "pinned-not-configured-failover-off");
});

test("pinned key not configured and key 1 exhausted: failover ON picks the next usable key; OFF none", async () => {
  const data = { keyMode: "2", keys: { "1": { exhaustedAt: NOW - HOUR } } };
  assert.equal(idOf((await sessionFor({ keys: [K1, null, K3], data })).session), 3);
  assert.equal((await sessionFor({ keys: [K1, null, K3], data: { ...data, failover: false } })).session.current(), null);
});

test("pinned key not configured and every configured key exhausted: null with failover ON or OFF", async () => {
  const data = { keyMode: "2", keys: { "1": { exhaustedAt: NOW - HOUR }, "3": { exhaustedAt: NOW - HOUR } } };
  const on = await sessionFor({ keys: [K1, null, K3], data });
  assert.equal(on.session.current(), null);
  assert.equal(on.session.reason, "pinned-not-configured-all-exhausted");
  assert.equal((await sessionFor({ keys: [K1, null, K3], data: { ...data, failover: false } })).session.current(), null);
});

// ---------- exhausted marks and the 6 h TTL ----------

test("Auto skips a key marked exhausted inside the TTL", async () => {
  const data = { keys: { "1": { exhaustedAt: NOW - HOUR, lastError: "403" } } };
  assert.equal(idOf((await sessionFor({ keys: [K1, K2], data })).session), 2);
});

test("Auto uses a key again once its mark is older than the TTL", async () => {
  const data = { keys: { "1": { exhaustedAt: NOW - 7 * HOUR } } };
  assert.equal(idOf((await sessionFor({ keys: [K1, K2], data })).session), 1);
});

test("TTL boundary: 1 ms inside is exhausted, exactly 6 h is usable again", () => {
  const mk = (age) => ({ keys: { "1": { exhaustedAt: NOW - age } } });
  assert.equal(isExhausted(mk(EXHAUSTED_TTL_MS - 1), 1, NOW), true);
  assert.equal(isExhausted(mk(EXHAUSTED_TTL_MS), 1, NOW), false);
  assert.equal(isExhausted(mk(EXHAUSTED_TTL_MS + 1), 1, NOW), false);
  assert.equal(isExhausted({ keys: { "1": { exhaustedAt: null } } }, 1, NOW), false);
  assert.equal(isExhausted({}, 1, NOW), false);
});

test("a mark on key 2 does not affect key 1", async () => {
  const data = { keys: { "2": { exhaustedAt: NOW - HOUR } } };
  assert.equal(idOf((await sessionFor({ keys: [K1, K2], data })).session), 1);
});

test("all configured keys exhausted inside the TTL: null (ScraperAPI is skipped)", async () => {
  const data = { keys: { "1": { exhaustedAt: NOW - HOUR }, "2": { exhaustedAt: NOW - 2 * HOUR } } };
  const { session } = await sessionFor({ keys: [K1, K2], data });
  assert.equal(session.current(), null);
  assert.equal(session.reason, "all-exhausted");
});

test("the only configured key is marked exhausted: null; an expired mark restores it", async () => {
  const marked = await sessionFor({ keys: [K1], data: { keys: { "1": { exhaustedAt: NOW - HOUR } } } });
  assert.equal(marked.session.current(), null);
  const expired = await sessionFor({ keys: [K1], data: { keys: { "1": { exhaustedAt: NOW - 8 * HOUR } } } });
  assert.equal(idOf(expired.session), 1);
});

// CHANGED IN STEP 4 (test 27). Step 3 honoured a pinned key even when it carried an exhausted
// mark, because switching away (failover) did not exist yet. Now:
//   failover ON  -> NEW: the pinned key is skipped, the lowest OTHER usable key is used
//   failover OFF -> unchanged: "always the pinned key", even if marked exhausted
test("pinned key with an exhausted mark: failover ON switches away, failover OFF keeps it", async () => {
  const marked = { keyMode: "2", keys: { "2": { exhaustedAt: NOW - HOUR } } };

  const on = await sessionFor({ keys: [K1, K2], data: marked });
  assert.equal(idOf(on.session), 1);
  assert.equal(on.session.reason, "pinned-exhausted");

  const off = await sessionFor({ keys: [K1, K2], data: { ...marked, failover: false } });
  assert.equal(idOf(off.session), 2, "failover OFF: always the pinned key");
  assert.equal(off.session.reason, "pinned");
});

test("pinned key exhausted and no other usable key: failover ON gives null, failover OFF keeps the pinned key", async () => {
  const data = { keyMode: "1", keys: { "1": { exhaustedAt: NOW - HOUR } } };
  const on = await sessionFor({ keys: [K1], data });
  assert.equal(on.session.current(), null);
  assert.equal(on.session.reason, "pinned-exhausted-all-exhausted");
  assert.equal(idOf((await sessionFor({ keys: [K1], data: { ...data, failover: false } })).session), 1);
});

test("Auto ignores the failover setting: it always skips exhausted keys", async () => {
  const data = { keyMode: "auto", failover: false, keys: { "1": { exhaustedAt: NOW - HOUR } } };
  assert.equal(idOf((await sessionFor({ keys: [K1, K2], data })).session), 2);
});

test("resolveKey is pure: same input, same answer, no I/O", () => {
  const configured = [{ id: 1, key: K1 }, { id: 2, key: K2 }];
  const a = resolveKey(configured, defaultSettings(), NOW);
  const b = resolveKey(configured, defaultSettings(), NOW);
  assert.deepEqual(a, b);
  assert.deepEqual(a.entry, { id: 1, key: K1 });
});

// ---------- Firestore trouble: fail open ----------

test("Firestore read throws: session still works from env with defaults", async () => {
  const { session } = await sessionFor({ keys: [K1, K2], dbOpts: { error: new Error("UNAVAILABLE") } });
  assert.equal(idOf(session), 1);
  assert.equal(session.keyMode, "auto");
});

test("readSettings itself throws: session still works (never rejects)", async () => {
  const { result: session } = await captureConsole(() =>
    createKeySession({ env: env([K1]), now: () => NOW, readSettings: async () => { throw new Error("boom"); } })
  );
  assert.equal(idOf(session), 1);
});

test("readSettings returns garbage: treated as defaults", async () => {
  for (const garbage of [null, undefined, "x", 42, []]) {
    const { result: session } = await captureConsole(() =>
      createKeySession({ env: env([K1, K2]), now: () => NOW, readSettings: async () => garbage })
    );
    assert.equal(idOf(session), 1);
  }
});

test("Firestore read slower than the timeout: defaults, even if the late doc says otherwise", async () => {
  const { session } = await sessionFor({
    keys: [K1, K2],
    data: { keyMode: "2" },
    dbOpts: { delayMs: 400 },
    timeoutMs: 40, // same code path as the 1.5 s default, just quicker to test
  });
  assert.equal(idOf(session), 1, "the slow doc (pin to key 2) must not be applied");
});

// ---------- snapshot: tiers and paused are read, not enforced ----------

test("tiers and paused are copied into the session and frozen", async () => {
  const data = { paused: true, tiers: { structured: false, direct: false } };
  const { session } = await sessionFor({ keys: [K1], data });
  assert.equal(session.paused, true);
  assert.deepEqual({ ...session.tiers }, { structured: false, upcitemdb: true, scraperPage: true, direct: false });
  assert.ok(Object.isFrozen(session.tiers));
  assert.deepEqual(session.current(), { id: 1, key: K1 }, "paused/tiers do NOT change the key yet");
});

test("current() is stable: same entry every call, frozen", async () => {
  const { session } = await sessionFor({ keys: [K1, K2] });
  assert.strictEqual(session.current(), session.current());
  assert.ok(Object.isFrozen(session.current()));
});

// ---------- exactly one read per flow ----------

test("one session = exactly one Firestore read, however often current() is called", async () => {
  const { session, stats } = await sessionFor({ keys: [K1, K2], data: { keyMode: "2" } });
  for (let i = 0; i < 25; i++) session.current();
  assert.equal(stats.reads, 1);
  assert.deepEqual(stats.paths, ["botSettings/global"]);
});

test("a settings edit after the session is created does not change it (resolved once)", async () => {
  let doc = { keyMode: "1" };
  let reads = 0;
  const { result: session } = await captureConsole(() =>
    createKeySession({ env: env([K1, K2]), now: () => NOW, readSettings: async () => { reads += 1; return { ...defaultSettings(), ...doc }; } })
  );
  doc = { keyMode: "2" }; // admin presses a button mid-flow
  assert.equal(idOf(session), 1);
  assert.equal(reads, 1);
});

// ---------- secrets ----------

test("no full key appears in any log line from the session or the store", async () => {
  const scenarios = [
    { keys: [K1, K2, K3] },
    { keys: [K1, K2, K3], data: { keyMode: "2" } },
    { keys: [K1], data: { keys: { "1": { exhaustedAt: NOW - HOUR } } } },
    { keys: [K1], dbOpts: { error: new Error("UNAVAILABLE") } },
    { keys: [K1, K2], data: { keyMode: "3" } },
  ];
  for (const sc of scenarios) {
    const { logs } = await sessionFor(sc);
    assert.ok(logs.length > 0, "the session should log its choice");
    const leaked = logs.some((line) => ALL_FAKE_KEYS.some((k) => line.includes(k)));
    assert.equal(leaked, false, "a key value reached the logs");
  }
});

test("the session log shows only the masked tail of the key", async () => {
  const { logs } = await sessionFor({ keys: [K1] });
  assert.ok(logs.some((l) => l.includes(`#1 (…${K1.slice(-4)})`)), "expected the masked key in the log");
});
