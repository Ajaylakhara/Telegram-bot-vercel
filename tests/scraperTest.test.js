"use strict";
// STEP 8: the "🧪 Test scraper" button. This file tests the module that makes the requests
// (routing/lib/scraperTest.js) and the store's claimTest. The menu handler is in
// settingsTest.menu.test.js. Fake keys only; node-fetch is replaced by the recorder.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const sf = require("./stubFetch"); // must come before scraperTest.js is loaded
const { makeWritableDb } = require("./fakeDb");
const { createFirestoreStore, TEST_INTERVAL_MS } = require("../routing/lib/settingsStore");
const T = require("../routing/lib/scraperTest");

const { FAKE_KEY, FAKE_KEY_2, FAKE_KEY_3, ALL_FAKE_KEYS, captureConsole, makeResponse } = sf;
const KEYS = [{ id: 1, key: FAKE_KEY }, { id: 2, key: FAKE_KEY_2 }, { id: 3, key: FAKE_KEY_3 }];
const keyOf = (url) => ALL_FAKE_KEYS.find((k) => url.includes(k));
const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");

// ---------------------------------------------------------------------------------------
// The request itself
// ---------------------------------------------------------------------------------------

test("the target URL is ONE named constant, https://www.example.com, used nowhere else", () => {
  assert.equal(T.TEST_TARGET_URL, "https://www.example.com");
  const src = read("routing/lib/scraperTest.js");
  assert.equal((src.match(/example\.com/g) || []).length, 1, "the domain is written exactly once");
  assert.ok(/const TEST_TARGET_URL = "https:\/\/www\.example\.com";/.test(src));
  assert.ok(!/example\.com/.test(read("routing/lib/settingsMenu.js")), "the menu does not repeat it");
  assert.equal(T.TEST_TIMEOUT_MS, 15000);
});

test("the request is the plain flat call: ONLY api_key and url, nothing else", () => {
  const u = new URL(T.buildTestUrl(FAKE_KEY));
  assert.equal(u.origin, "https://api.scraperapi.com");
  assert.equal(u.pathname, "/");
  assert.deepEqual([...u.searchParams.keys()].sort(), ["api_key", "url"]);
  assert.equal(u.searchParams.get("api_key"), FAKE_KEY);
  assert.equal(u.searchParams.get("url"), T.TEST_TARGET_URL);
  const s = T.buildTestUrl(FAKE_KEY);
  for (const forbidden of ["structured", "amazon", "account", "render", "premium", "ultra", "country", "autoparse", "output_format", "session"]) {
    assert.ok(!s.toLowerCase().includes(forbidden), `must not contain ${forbidden}`);
  }
});

test("the module never calls the structured Amazon endpoint or /account (checked on the code, comments removed)", () => {
  const code = stripComments(read("routing/lib/scraperTest.js"));
  assert.ok(!/structured/i.test(code));
  assert.ok(!/\/account/i.test(code));
  assert.ok(!/amazon/i.test(code));
});

test("running the test sends exactly one request per configured key, each with its own key", async () => {
  sf.reset(() => makeResponse(200, "ok"));
  await T.runKeyTests(KEYS, { timeoutMs: 1000 });
  assert.equal(sf.calls.length, 3);
  assert.deepEqual(sf.calls.map(keyOf).sort(), [...ALL_FAKE_KEYS].sort());
  for (const url of sf.calls) assert.deepEqual([...new URL(url).searchParams.keys()].sort(), ["api_key", "url"]);
});

// ---------------------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------------------

const lineFor = (results, id) => {
  const v = T.renderTestResults(results);
  return v.text.split("\n").find((l) => l.startsWith(`Key ${id} `));
};

test("200 and 404 are OK (404 means the key worked; the target page just does not exist)", async () => {
  for (const status of [200, 404]) {
    sf.reset(() => makeResponse(status, ""));
    const r = await T.runKeyTests([KEYS[0]], { timeoutMs: 1000 });
    assert.deepEqual(r, [{ id: 1, tail: "…1111", kind: "ok", status }]);
    assert.equal(lineFor(r, 1), "Key 1 …1111: OK");
  }
});

test("403 is exhausted, 401 is invalid, 429 is rate limited; each with its own wording", async () => {
  const byKey = { [FAKE_KEY]: 200, [FAKE_KEY_2]: 403, [FAKE_KEY_3]: 401 };
  sf.reset((url) => makeResponse(byKey[keyOf(url)], ""));
  const r = await T.runKeyTests(KEYS, { timeoutMs: 1000 });
  assert.equal(lineFor(r, 1), "Key 1 …1111: OK");
  assert.equal(lineFor(r, 2), "Key 2 …2222: exhausted (403)");
  assert.equal(lineFor(r, 3), "Key 3 …3333: invalid (401)");
  sf.reset(() => makeResponse(429, ""));
  const r2 = await T.runKeyTests([KEYS[0]], { timeoutMs: 1000 });
  assert.equal(lineFor(r2, 1), "Key 1 …1111: rate limited (429)");
});

test("any other status (500, 400, 502) is shown as an error with its number, never as OK", async () => {
  for (const status of [500, 400, 502, 503, 302]) {
    sf.reset(() => makeResponse(status, ""));
    const r = await T.runKeyTests([KEYS[1]], { timeoutMs: 1000 });
    assert.equal(r[0].kind, "http");
    assert.equal(lineFor(r, 2), `Key 2 …2222: error (HTTP ${status})`);
  }
});

test("a timeout (the request never answers) is 'error or timeout' and is cut off at the per-key limit", async () => {
  let signal;
  sf.reset((url, opts) => { signal = opts && opts.signal; return new Promise(() => {}); });
  const t0 = Date.now();
  const { result: r } = await captureConsole(() => T.runKeyTests([KEYS[0]], { timeoutMs: 60 }));
  const took = Date.now() - t0;
  assert.equal(lineFor(r, 1), "Key 1 …1111: error or timeout");
  assert.ok(took >= 50 && took < 1000, `took ${took} ms`);
  assert.ok(signal && signal.aborted === true, "the request was aborted, not just abandoned");
});

test("a network error (fetch throws, message contains the full URL with the key) is 'error or timeout' and the log is redacted", async () => {
  sf.reset((url) => { throw new Error(`request to ${url} failed, reason: connect ECONNREFUSED`); });
  const { result: r, logs } = await captureConsole(() => T.runKeyTests(KEYS, { timeoutMs: 1000 }));
  for (const id of [1, 2, 3]) assert.ok(lineFor(r, id).endsWith(": error or timeout"));
  assert.ok(logs.length >= 3);
  const all = logs.join("\n") + JSON.stringify(r);
  for (const k of ALL_FAKE_KEYS) assert.ok(!all.includes(k), "no full key in logs or results");
  assert.ok(logs.every((l) => l.includes("…")), "the log shows only the masked tail");
});

test("one key failing or hanging never changes another key's result, and the run still finishes", async () => {
  sf.reset((url) => {
    const k = keyOf(url);
    if (k === FAKE_KEY) return new Promise(() => {}); // hangs
    if (k === FAKE_KEY_2) throw new Error("boom " + url);
    return makeResponse(200, "ok");
  });
  const { result: r } = await captureConsole(() => T.runKeyTests(KEYS, { timeoutMs: 60 }));
  assert.equal(lineFor(r, 1), "Key 1 …1111: error or timeout");
  assert.equal(lineFor(r, 2), "Key 2 …2222: error or timeout");
  assert.equal(lineFor(r, 3), "Key 3 …3333: OK");
});

test("a response with no status, or a null response, is an error, never a throw", async () => {
  for (const res of [null, undefined, {}, { status: "abc" }]) {
    sf.reset(() => res);
    const { result: r } = await captureConsole(() => T.runKeyTests([KEYS[0]], { timeoutMs: 1000 }));
    assert.equal(r[0].kind, "error");
  }
});

test("the response body is never used (no .json(), no key can leak from it)", async () => {
  let used = [];
  sf.reset(() => ({ status: 200, json: () => used.push("json"), text: () => { used.push("text"); return Promise.resolve(FAKE_KEY); } }));
  const r = await T.runKeyTests([KEYS[0]], { timeoutMs: 1000 });
  assert.ok(!used.includes("json"));
  assert.ok(!JSON.stringify(r).includes(FAKE_KEY));
});

// ---------------------------------------------------------------------------------------
// Parallel
// ---------------------------------------------------------------------------------------

test("keys are tested IN PARALLEL: all three requests are in flight before any answer", async () => {
  const release = [];
  sf.reset(() => new Promise((resolve) => release.push(() => resolve(makeResponse(200, "ok")))));
  const run = T.runKeyTests(KEYS, { timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sf.calls.length, 3, "all three started while none has answered");
  assert.equal(release.length, 3);
  release.forEach((f) => f());
  const r = await run;
  assert.deepEqual(r.map((x) => x.kind), ["ok", "ok", "ok"]);
  assert.deepEqual(r.map((x) => x.id), [1, 2, 3], "results keep the key order");
});

test("parallel timing: three keys that each take 120 ms finish in about 120 ms, not 360", async () => {
  sf.reset(() => new Promise((resolve) => setTimeout(() => resolve(makeResponse(200, "ok")), 120)));
  const t0 = Date.now();
  await T.runKeyTests(KEYS, { timeoutMs: 5000 });
  const took = Date.now() - t0;
  assert.ok(took < 300, `took ${took} ms`);
});

// ---------------------------------------------------------------------------------------
// The message
// ---------------------------------------------------------------------------------------

test("results message: plain text, one line per key, the credit sentence, a Back button (st:m), no full key", async () => {
  const byKey = { [FAKE_KEY]: 200, [FAKE_KEY_2]: 403, [FAKE_KEY_3]: 401 };
  sf.reset((url) => makeResponse(byKey[keyOf(url)], ""));
  const v = T.renderTestResults(await T.runKeyTests(KEYS, { timeoutMs: 1000 }));
  assert.deepEqual(v.reply_markup.inline_keyboard, [[{ text: "⬅️ Back", callback_data: "st:m" }]]);
  assert.ok(v.text.startsWith("🧪 Scraper test\n\n"));
  assert.equal(v.text.split("\n").filter((l) => /^Key \d /.test(l)).length, 3);
  assert.ok(v.text.includes("The test may use up to about 1 credit per key that answered (not confirmed by the docs)."));
  assert.ok(v.text.includes("Failed requests are not charged, according to the docs' status-code page."));
  assert.ok(v.text.includes("Report only: no key was marked or cleared, nothing was saved and no alert was sent."));
  for (const k of ALL_FAKE_KEYS) assert.ok(!v.text.includes(k));
  assert.ok(!("parse_mode" in v));
  assert.ok(v.text.length < 4000);
  const failed = T.renderTestFailed();
  assert.equal(failed.text, "Test failed, try again");
  assert.deepEqual(failed.reply_markup.inline_keyboard, [[{ text: "⬅️ Back", callback_data: "st:m" }]]);
});

test("scraperTest.js is report-only by construction: it does not load the store, alerts, Firestore or Telegram", () => {
  const code = stripComments(read("routing/lib/scraperTest.js"));
  const requires = [...code.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(requires.sort(), ["./scraperKeys", "node-fetch"]);
  assert.ok(!/markFailure|clearMark|claimAlert|claimTest|saveSettings|sendToAdmins|runTransaction|\.set\(|\.update\(/.test(code));
});

// ---------------------------------------------------------------------------------------
// claimTest (the cooldown in the store)
// ---------------------------------------------------------------------------------------

const T0 = 1_800_000_000_000;

test("the cooldown is 60 s", () => {
  assert.equal(TEST_INTERVAL_MS, 60000);
});

test("claimTest: the first claim wins and writes ONLY lastTestAt in one transaction (merge), on a missing document too", async () => {
  const w = makeWritableDb();
  const s = createFirestoreStore(w.db);
  assert.deepEqual(await s.claimTest(T0), { claimed: true, lastAt: null });
  assert.deepEqual(w.doc(), { lastTestAt: T0 });
  assert.equal(w.stats.transactions, 1);
  assert.equal(w.stats.writes, 0, "no plain write");
  assert.equal(w.stats.reads, 0, "no plain read");
  assert.deepEqual(w.stats.txSets, [{ path: "botSettings/global", data: { lastTestAt: T0 }, merge: true }]);
});

test("claimTest boundary: 59.9 s after the last run is refused, exactly 60 s is allowed", async () => {
  const w = makeWritableDb({ data: { lastTestAt: T0 } });
  const s = createFirestoreStore(w.db);
  assert.deepEqual(await s.claimTest(T0 + 59_900), { claimed: false, lastAt: T0 });
  assert.deepEqual(await s.claimTest(T0 + 59_999), { claimed: false, lastAt: T0 });
  assert.equal(w.doc().lastTestAt, T0, "a refusal writes nothing");
  assert.equal(w.stats.txWrites, 0);
  assert.deepEqual(await s.claimTest(T0 + 60_000), { claimed: true, lastAt: T0 });
  assert.equal(w.doc().lastTestAt, T0 + 60_000);
});

test("claimTest: two callers at the same moment, exactly one wins", async () => {
  const w = makeWritableDb();
  const s = createFirestoreStore(w.db);
  const r = await Promise.all([s.claimTest(T0), s.claimTest(T0), s.claimTest(T0 + 1)]);
  assert.equal(r.filter((x) => x.claimed).length, 1);
  assert.equal(w.stats.txWrites, 1);
});

test("claimTest: it leaves every other field alone", async () => {
  const data = { keyMode: "2", failover: false, paused: true, pausedAt: 5, alertsOn: false, lastAlertAt: 7, keys: { "1": { exhaustedAt: 9, lastError: "403", lastOkAt: null } } };
  const w = makeWritableDb({ data });
  await createFirestoreStore(w.db).claimTest(T0);
  assert.deepEqual(w.doc(), { ...data, lastTestAt: T0 });
});

test("claimTest: a lastTestAt far in the FUTURE (bad clock, hand edit) never locks the button; a slightly future one still does", async () => {
  const far = makeWritableDb({ data: { lastTestAt: T0 + 3 * 60_000 } });
  assert.equal((await createFirestoreStore(far.db).claimTest(T0)).claimed, true);
  const near = makeWritableDb({ data: { lastTestAt: T0 + 5_000 } });
  assert.equal((await createFirestoreStore(near.db).claimTest(T0)).claimed, false);
});

test("claimTest: junk in lastTestAt counts as 'never ran'", async () => {
  for (const junk of ["yesterday", -5, null, {}, NaN]) {
    const w = makeWritableDb({ data: { lastTestAt: junk } });
    assert.equal((await createFirestoreStore(w.db).claimTest(T0)).claimed, true, JSON.stringify(junk));
  }
});

test("claimTest rejects when the transaction fails or there is no database (the menu then runs nothing)", async () => {
  const w = makeWritableDb({ failTransaction: new Error("UNAVAILABLE") });
  await assert.rejects(() => createFirestoreStore(w.db).claimTest(T0), /UNAVAILABLE/);
  await assert.rejects(() => createFirestoreStore(null).claimTest(T0), /Firestore not available/);
});

test("lastTestAt is written ONLY by claimTest: saveSettings refuses it, with or without other fields", async () => {
  const w = makeWritableDb();
  const s = createFirestoreStore(w.db);
  for (const patch of [{ lastTestAt: T0 }, { lastTestAt: null }, { alertsOn: false, lastTestAt: T0 }]) {
    await assert.rejects(() => s.saveSettings(patch, 1, 1), Error, JSON.stringify(patch));
  }
  assert.equal(w.stats.writes, 0);
  // and nothing else in the store source writes the field: one tx.set, inside claimTest
  const src = read("routing/lib/settingsStore.js");
  const writes = src.match(/\.set\([^)]*lastTestAt/g) || [];
  assert.equal(writes.length, 1, "exactly one write of lastTestAt in the store");
  const claim = src.slice(src.indexOf("async claimTest("));
  assert.ok(claim.includes("tx.set(ref, { lastTestAt: now }"), "and it is inside claimTest");
  const save = src.slice(src.indexOf("async saveSettings("), src.indexOf("async claimAlert("));
  assert.ok(!/lastTestAt/.test(save), "saveSettings never mentions it");
});
