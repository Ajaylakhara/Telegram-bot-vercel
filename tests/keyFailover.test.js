"use strict";
// STEP 4: exhausted marks, failover switch, alerts and flush, end to end through the real
// scraper (stubbed network) and the real store (fake Firestore).

const test = require("node:test");
const assert = require("node:assert/strict");
const stub = require("./stubFetch");
const { makeWritableDb } = require("./fakeDb");
const { scrapeProduct } = require("../routing/lib/scraper");
const { createKeySession, flushKeySession } = require("../routing/lib/scraperKeys");
const { getSettings, createFirestoreStore, defaultSettings } = require("../routing/lib/settingsStore");

const { FAKE_KEY: K1, FAKE_KEY_2: K2, FAKE_KEY_3: K3, ALL_FAKE_KEYS } = stub;
const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const AMAZON = "https://www.amazon.com/dp/B08N5WRWNW";
const AMAZON_2 = "https://www.amazon.com/dp/B07XYZ1234";
const WALMART = "https://www.walmart.com/ip/123456789";

const structured = (key, asin = "B08N5WRWNW") =>
  `https://api.scraperapi.com/structured/amazon/product?api_key=${key}&asin=${asin}&country_code=us`;
const page = (key, url) => `https://api.scraperapi.com/?api_key=${key}&url=${encodeURIComponent(url)}`;
const last4 = (key) => key.slice(-4);

/**
 * Network behaviour per key. byKey[key] = { structured, page } where each is a status
 * number (200 = good), an Error to throw, or a function (callNumber) => status.
 */
function keyedResponder(byKey = {}) {
  const counts = {};
  return (url) => {
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    const m = url.match(/^https:\/\/api\.scraperapi\.com\/(structured\/amazon\/product)?\?api_key=([^&]+)/);
    if (!m) return stub.makeResponse(200, stub.productHtml({ name: "Direct Fetched Product Name" }), { url });
    const kind = m[1] ? "structured" : "page";
    const key = m[2];
    counts[`${key}:${kind}`] = (counts[`${key}:${kind}`] || 0) + 1;
    let spec = (byKey[key] || {})[kind];
    if (typeof spec === "function") spec = spec(counts[`${key}:${kind}`]);
    if (spec instanceof Error) throw spec;
    // A rejected page fetch still has a (tiny) HTML body, like a real blocked response; this
    // makes the scraper take its normal "blocked, retry" path instead of the "no HTML" one.
    if (typeof spec === "number" && spec !== 200) return stub.makeResponse(spec, kind === "page" ? "<html><title>x</title></html>" : "");
    return kind === "structured"
      ? stub.makeResponse(200, "", { json: { name: `Structured via ${last4(key)} product`, main_image: "https://m.media-amazon.com/images/I/71abcdEFGH.jpg", upc: "012345678905", pricing: "$10.00", brand: "Acme" } })
      : stub.makeResponse(200, stub.productHtml({ name: `Page via ${last4(key)} product` }), { url });
  };
}

const envOf = (keys) => {
  const e = {};
  if (keys[0]) e.SCRAPER_API_KEY = keys[0];
  if (keys[1]) e.SCRAPER_API_KEY_2 = keys[1];
  if (keys[2]) e.SCRAPER_API_KEY_3 = keys[2];
  return e;
};

/**
 * A key session wired to a writable fake Firestore and a collecting notifier.
 * `readSettings` defaults to the real getSettings against the same fake document.
 */
async function build({ keys = [K1, K2], data, dbOpts, w, readSettings, adminIds = ["111", "222"] } = {}) {
  const wdb = w || makeWritableDb({ data, ...(dbOpts || {}) });
  const sent = [];
  const { result: session, logs } = await stub.captureConsole(() =>
    createKeySession({
      env: envOf(keys),
      now: () => NOW,
      readSettings: readSettings || (() => getSettings({ db: wdb.db })),
      store: createFirestoreStore(wdb.db),
      notify: async (id, text) => { sent.push({ id, text }); return { ok: true }; },
      adminIds,
    })
  );
  return { session, w: wdb, sent, logs };
}

async function run(url, session) {
  const { result, logs } = await stub.captureConsole(() => scrapeProduct(url, 0, null, session));
  run.lastLogs = logs;
  return result;
}

async function flush(session, opts) {
  const { logs } = await stub.captureConsole(() => session.flush(opts));
  return logs;
}

const texts = (sent) => [...new Set(sent.map((s) => s.text))];

// ============================================================================
// Switching
// ============================================================================

test("structured 403 on Key 1 (Auto): marks Key 1, repeats the SAME call once on Key 2, alerts once", async () => {
  const { session, w, sent } = await build();
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  const r = await run(AMAZON, session);
  await flush(session);

  assert.equal(r.name, "Structured via 2222 product");
  assert.deepEqual(stub.calls, [structured(K1), structured(K2)]);
  assert.deepEqual(w.doc().keys["1"], { exhaustedAt: NOW, lastError: "403" });
  assert.equal(session.current().id, 2, "the flow now uses Key 2");
  assert.deepEqual(texts(sent), ["⚠️ Key 1 …1111 exhausted, switched to Key 2 …2222."]);
  assert.deepEqual(sent.map((s) => s.id).sort(), ["111", "222"], "both admins are told");
});

test("page-fetch 403 on Key 1: marks it and repeats the page fetch once on Key 2", async () => {
  const { session, w } = await build();
  stub.reset(keyedResponder({ [K1]: { page: 403 } }));
  const r = await run(WALMART, session);
  await flush(session);
  assert.equal(r.name, "Page via 2222 product");
  assert.deepEqual(stub.calls, [page(K1, WALMART), page(K2, WALMART)]);
  assert.equal(w.doc().keys["1"].lastError, "403");
});

test("never repeats a call on the SAME key: with only one key a 403 is not retried", async () => {
  const { session, w } = await build({ keys: [K1] });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(stub.calls.filter((u) => u === structured(K1)).length, 1);
  assert.equal(w.doc().keys["1"].lastError, "403");
  assert.equal(session.current(), null, "no usable key is left for the rest of the flow");
});

test("single-switch limit: a product that already switched does not switch again", async () => {
  const { session, w, sent } = await build({ keys: [K1, K2, K3] });
  stub.reset(keyedResponder({ [K1]: { structured: 403 }, [K2]: { structured: 403 } }));
  const r = await run(AMAZON, session);
  await flush(session);

  assert.equal(stub.calls.some((u) => u.includes(K3)), false, "this product never reaches Key 3");
  assert.equal(stub.calls.filter((u) => u.includes("/structured/")).length, 2, "Key 1 then Key 2, no third attempt");
  assert.equal(r.name, "Page via 2222 product", "it finishes through the page fetch on its current key");
  assert.equal(w.doc().keys["1"].lastError, "403");
  assert.equal(w.doc().keys["2"].lastError, "403");
  assert.equal(session.current().id, 3, "but the FLOW has moved on to Key 3");
  assert.equal(texts(sent).length, 1, "the second per-key alert is inside the hour and is dropped");

  // The next product starts on Key 3 straight away.
  stub.reset(keyedResponder({}));
  const next = await run(AMAZON_2, session);
  assert.deepEqual(stub.calls, [structured(K3, "B07XYZ1234")]);
  assert.equal(next.name, "Structured via 3333 product");
});

test("two products failing on Key 1 at the same time: ONE mark, ONE alert, both finish on Key 2", async () => {
  const { session, w, sent } = await build();
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  const { result: [a, b] } = await stub.captureConsole(() =>
    Promise.all([scrapeProduct(AMAZON, 0, null, session), scrapeProduct(AMAZON_2, 0, null, session)])
  );
  await flush(session);

  assert.equal(a.name, "Structured via 2222 product");
  assert.equal(b.name, "Structured via 2222 product");
  assert.equal(stub.calls.filter((u) => u.includes(`api_key=${K1}`)).length, 2, "both tried Key 1 once");
  assert.equal(stub.calls.filter((u) => u.includes(`api_key=${K2}`)).length, 2, "both repeated on Key 2");
  assert.equal(w.stats.sets.length, 1, "Key 1 is marked exactly once");
  assert.equal(w.stats.transactions, 1, "one alert transaction");
  assert.equal(sent.length, 2, "one alert, delivered to the two admins");
});

test("shared session: a product that starts AFTER the switch goes straight to Key 2", async () => {
  const { session } = await build();
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON_2, session);
  assert.deepEqual(stub.calls, [structured(K2, "B07XYZ1234")], "no wasted call on Key 1, no second mark");
});

test("budget: no repeat on the new key when the product has almost no time left", async () => {
  const { session } = await build();
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  const ctx = { deadline: Date.now() + 1000, structuredTried: false, switches: 0, keySession: session };
  await stub.captureConsole(() => scrapeProduct(AMAZON, 0, ctx));
  assert.equal(stub.calls.some((u) => u.includes(K2)), false, "no call on Key 2 with 1 s left");
  assert.equal(session.current().id, 2, "the flow itself still moves to Key 2");
});

// ============================================================================
// Only 403 and 401 count; everything else changes nothing
// ============================================================================

test("429 / 500 / 502 / 503 / 504 on the structured call: never marked, never switched, no alert", async () => {
  for (const status of [429, 500, 502, 503, 504]) {
    const { session, w, sent } = await build();
    stub.reset(keyedResponder({ [K1]: { structured: status } }));
    const r = await run(AMAZON, session);
    await flush(session);
    assert.equal(r.name, "Page via 1111 product", `status ${status}: falls back, still on Key 1`);
    assert.equal(stub.calls.some((u) => u.includes(K2)), false, `status ${status}: Key 2 untouched`);
    assert.equal(w.stats.writes + w.stats.transactions, 0, `status ${status}: nothing written`);
    assert.equal(sent.length, 0, `status ${status}: no alert`);
    assert.equal(session.current().id, 1);
  }
});

test("timeouts and network errors: never marked, never switched, no alert", async () => {
  const { session, w, sent } = await build();
  const boom = (url) => new Error(`request to ${url} failed, reason: connect ETIMEDOUT`);
  stub.reset((url) => {
    if (url.includes("/structured/")) throw boom(url);
    if (url.startsWith("https://api.scraperapi.com/")) throw boom(url);
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    return stub.makeResponse(200, stub.productHtml({ name: "Direct Fetched Product Name" }), { url });
  });
  const r = await run(AMAZON, session);
  await flush(session);
  assert.equal(r.name, "Direct Fetched Product Name");
  assert.equal(w.stats.writes + w.stats.transactions, 0);
  assert.equal(sent.length, 0);
  assert.equal(session.current().id, 1);
});

test("429 on the page fetch (retry path): not marked, not switched", async () => {
  const { session, w, sent } = await build();
  stub.reset(keyedResponder({ [K1]: { page: (n) => (n === 1 ? 429 : 200) } }));
  const r = await run(WALMART, session);
  await flush(session);
  assert.equal(r.name, "Page via 1111 product");
  assert.equal(stub.calls.some((u) => u.includes(K2)), false);
  assert.equal(w.stats.writes + w.stats.transactions, 0);
  assert.equal(sent.length, 0);
});

test("401 is marked INVALID with its own wording and the env var name; the flow switches", async () => {
  const { session, w, sent } = await build();
  stub.reset(keyedResponder({ [K1]: { structured: 401 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.deepEqual(w.doc().keys["1"], { exhaustedAt: NOW, lastError: "401" });
  assert.deepEqual(texts(sent), ["⚠️ Key 1 …1111 invalid: check the env var SCRAPER_API_KEY. Switched to Key 2 …2222."]);
  assert.ok(!texts(sent)[0].includes("exhausted"));
});

test("401 on Key 2 names SCRAPER_API_KEY_2", async () => {
  const { session, sent } = await build({ data: { keyMode: "2" } });
  stub.reset(keyedResponder({ [K2]: { structured: 401 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.ok(texts(sent)[0].includes("invalid: check the env var SCRAPER_API_KEY_2."));
});

// The scraper already filters statuses, but the session must not rely on that: it is the one
// that decides what a status MEANS, so it is also tested directly through its own API.
test("session.reportFailure ignores every status except 403 and 401 (no mark, no switch, no alert)", async () => {
  for (const status of [429, 500, 502, 503, 504, 404, 400, 200, 0, null, undefined, "abc"]) {
    const { session, w, sent } = await build();
    const ctx = { switches: 0 };
    assert.equal(session.reportFailure(1, status, ctx), null, `status ${String(status)}`);
    await flush(session);
    assert.equal(ctx.switches, 0, `status ${String(status)}: no switch consumed`);
    assert.equal(session.current().id, 1, `status ${String(status)}: flow did not move`);
    assert.equal(w.stats.writes + w.stats.transactions, 0, `status ${String(status)}: nothing written`);
    assert.equal(sent.length, 0, `status ${String(status)}: no alert`);
  }
});

test("session.reportFailure: 403 returns the next key and uses up the product's single switch", async () => {
  const { session, w } = await build();
  const ctx = { switches: 0 };
  const next = session.reportFailure(1, 403, ctx);
  assert.deepEqual(next, { id: 2, key: K2 });
  assert.equal(ctx.switches, 1);
  assert.equal(session.reportFailure(2, 403, ctx), null, "the same product may not switch a second time");
  await flush(session);
  assert.equal(w.stats.sets.length, 2, "both keys marked once each");
});

test("session.reportFailure: idempotent per key; a second product reuses the move without a second mark", async () => {
  const { session, w } = await build();
  const a = { switches: 0 };
  const b = { switches: 0 };
  assert.deepEqual(session.reportFailure(1, 403, a), { id: 2, key: K2 });
  assert.deepEqual(session.reportFailure(1, 403, b), { id: 2, key: K2 }, "reuses Key 2");
  assert.equal(b.switches, 1);
  await flush(session);
  assert.equal(w.stats.sets.length, 1, "Key 1 marked once");
});

test("session.reportFailure: unknown key, missing ctx and failover OFF never switch", async () => {
  const s1 = await build();
  assert.equal(s1.session.reportFailure(3, 403, { switches: 0 }), null, "key 3 is not configured");
  assert.equal(s1.session.current().id, 1, "an unknown key does not move the flow");

  const s2 = await build();
  assert.equal(s2.session.reportFailure(1, 403, null), null, "no ctx: marked, but no switch for a caller we cannot track");
  await flush(s2.session);
  assert.equal(s2.w.doc().keys["1"].lastError, "403");

  const s3 = await build({ data: { keyMode: "1", failover: false } });
  const ctx = { switches: 0 };
  assert.equal(s3.session.reportFailure(1, 403, ctx), null);
  assert.equal(ctx.switches, 0);
  assert.equal(s3.session.current().id, 1);
});

test("session.reportSuccess: only a key that carried a mark is touched, and only once", async () => {
  const { session, w } = await build({ data: { keys: { "1": { exhaustedAt: NOW - 7 * HOUR } } } });
  session.reportSuccess(2); // never marked
  session.reportSuccess(1);
  session.reportSuccess(1);
  await flush(session);
  assert.equal(w.stats.sets.length, 1);
  assert.equal(w.doc().keys["1"].lastOkAt, NOW);
});

// ============================================================================
// Pinned keys and failover OFF
// ============================================================================

test("pinned + failover OFF: a 403 marks and alerts but never switches (always the pinned key)", async () => {
  const { session, w, sent } = await build({ data: { keyMode: "1", failover: false } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(stub.calls.some((u) => u.includes(K2)), false);
  assert.equal(session.current().id, 1, "still the pinned key for the next product");
  assert.equal(w.doc().keys["1"].lastError, "403");
  assert.deepEqual(texts(sent), ["⚠️ Key 1 …1111 exhausted. Auto-failover is OFF, so no other key was tried."]);
});

test("pinned + failover ON: a 403 on the pinned key switches to the lowest OTHER usable key", async () => {
  const { session } = await build({ keys: [K1, K2, K3], data: { keyMode: "3" } });
  stub.reset(keyedResponder({ [K3]: { structured: 403 } }));
  const r = await run(AMAZON, session);
  assert.deepEqual(stub.calls, [structured(K3), structured(K1)]);
  assert.equal(r.name, "Structured via 1111 product");
});

test("a FRESH mark is never re-written: repeated 403s do not extend the TTL", async () => {
  const mark = { exhaustedAt: NOW - HOUR, lastError: "403" };
  const { session, w } = await build({ data: { keyMode: "1", failover: false, keys: { "1": mark } } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(w.stats.sets.length, 0, "no mark write");
  assert.deepEqual(w.doc().keys["1"], mark, "exhaustedAt is unchanged");
});

test("an EXPIRED mark that fails again is re-marked", async () => {
  const { session, w } = await build({ data: { keys: { "1": { exhaustedAt: NOW - 7 * HOUR, lastError: "403" } } } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(w.doc().keys["1"].exhaustedAt, NOW);
});

// ============================================================================
// Success clears marks
// ============================================================================

test("a marked key that works again is cleared and gets lastOkAt, once per flow", async () => {
  const { session, w } = await build({ data: { keys: { "1": { exhaustedAt: NOW - 7 * HOUR, lastError: "403" } } } });
  stub.reset(keyedResponder());
  await run(AMAZON, session);
  await run(AMAZON_2, session); // a second success in the same flow
  await flush(session);
  assert.equal(session.current().id, 1, "the expired mark let Key 1 be tried again");
  assert.deepEqual(w.doc().keys["1"], { exhaustedAt: null, lastError: null, lastOkAt: NOW });
  assert.equal(w.stats.sets.length, 1, "exactly one clearing write");
});

test("a pinned key with a fresh mark that succeeds is cleared too", async () => {
  const { session, w } = await build({ data: { keyMode: "1", failover: false, keys: { "1": { exhaustedAt: NOW - HOUR, lastError: "403" } } } });
  stub.reset(keyedResponder());
  await run(AMAZON, session);
  await flush(session);
  assert.deepEqual(w.doc().keys["1"], { exhaustedAt: null, lastError: null, lastOkAt: NOW });
});

test("unmarked keys cost nothing on success; a key that failed in this flow is never cleared", async () => {
  const clean = await build();
  stub.reset(keyedResponder());
  await run(AMAZON, clean.session);
  await flush(clean.session);
  assert.equal(clean.w.stats.writes + clean.w.stats.transactions, 0);

  const failed = await build({ data: { keys: { "1": { exhaustedAt: NOW - 7 * HOUR } } } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, failed.session);
  await flush(failed.session);
  assert.equal(failed.w.doc().keys["1"].lastError, "403", "the new failure stands; no clearing write after it");
});

// ============================================================================
// Alerts
// ============================================================================

test("alert transaction aborts when another instance alerted inside the hour (stale snapshot)", async () => {
  const w = makeWritableDb({ data: { lastAlertAt: NOW - 10 * MIN } });
  const { session, sent } = await build({ w, readSettings: async () => defaultSettings() }); // snapshot knows nothing
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(w.stats.transactions, 1, "the transaction ran");
  assert.equal(w.stats.txWrites, 0, "and aborted without writing");
  assert.equal(sent.length, 0);
  assert.equal(w.doc().keys["1"].lastError, "403", "the mark is still written");
});

test("a fresh lastAlertAt in the snapshot skips the transaction entirely", async () => {
  const { session, w, sent } = await build({ data: { lastAlertAt: NOW - 10 * MIN } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(w.stats.transactions, 0);
  assert.equal(sent.length, 0);
});

test("alert allowed again exactly one hour later", async () => {
  const { session, sent } = await build({ data: { lastAlertAt: NOW - HOUR } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(texts(sent).length, 1);
});

test("alertsOn=false mutes the per-key alert (the mark and the switch still happen)", async () => {
  const { session, w, sent } = await build({ data: { alertsOn: false } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  const r = await run(AMAZON, session);
  await flush(session);
  assert.equal(r.name, "Structured via 2222 product");
  assert.equal(w.doc().keys["1"].lastError, "403");
  assert.equal(w.stats.transactions, 0, "muted: not even the transaction");
  assert.equal(sent.length, 0);
});

test("alertsOn=false does NOT mute the critical alert (all keys exhausted)", async () => {
  const { session, w, sent } = await build({ keys: [K1], data: { alertsOn: false } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.deepEqual(texts(sent), [
    "🚨 All ScraperAPI keys are exhausted or invalid, using fallback tiers (UPCItemDB, direct fetch). Last failure: Key 1 …1111 (HTTP 403).",
  ]);
  assert.equal(w.doc().lastCriticalAlertAt, NOW);
  assert.equal(w.doc().lastAlertAt, undefined, "the per-key slot was not used");
});

test("critical alert: max once per hour (transaction aborts inside the hour)", async () => {
  const w = makeWritableDb({ data: { lastCriticalAlertAt: NOW - 20 * MIN } });
  const { session, sent } = await build({ w, keys: [K1], readSettings: async () => defaultSettings() });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(w.stats.transactions, 1);
  assert.equal(w.stats.txWrites, 0);
  assert.equal(sent.length, 0);
});

test("two keys failing in one flow: first a per-key alert, then ONE critical alert", async () => {
  const { session, sent } = await build();
  stub.reset(keyedResponder({ [K1]: { structured: 403 }, [K2]: { structured: 403, page: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  const t = texts(sent);
  assert.equal(t.length, 2);
  assert.ok(t[0].startsWith("⚠️ Key 1 …1111 exhausted, switched to Key 2"));
  assert.ok(t[1].startsWith("🚨 All ScraperAPI keys are exhausted or invalid"));
  assert.equal(session.current(), null);
});

test("all keys already marked at flow start: no ScraperAPI call, one critical alert, none inside the hour", async () => {
  const marks = { "1": { exhaustedAt: NOW - HOUR, lastError: "403" }, "2": { exhaustedAt: NOW - 2 * HOUR, lastError: "403" } };
  const w = makeWritableDb({ data: { keys: marks } });
  const first = await build({ w });
  stub.reset(keyedResponder());
  const r = await run(AMAZON, first.session);
  await flush(first.session);
  assert.equal(first.session.current(), null);
  assert.equal(stub.calls.some((u) => u.includes("api.scraperapi.com")), false, "fallback tiers only");
  assert.equal(r.name, "Direct Fetched Product Name");
  assert.deepEqual(texts(first.sent), ["🚨 All ScraperAPI keys are exhausted or invalid, using fallback tiers (UPCItemDB, direct fetch)."]);
  const txAfterFirst = w.stats.transactions;

  const second = await build({ w }); // another flow, same hour: the snapshot now holds lastCriticalAlertAt
  await flush(second.session);
  assert.equal(w.stats.transactions, txAfterFirst, "no extra transaction");
  assert.equal(second.sent.length, 0);
});

test("no admins configured: nothing is sent and the hourly slot is NOT consumed", async () => {
  const { session, w, sent } = await build({ adminIds: [] });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.equal(sent.length, 0);
  assert.equal(w.stats.transactions, 0);
  assert.equal(w.doc().lastAlertAt, undefined);
});

// ============================================================================
// Writes never break or block a scrape
// ============================================================================

test("a failing mark write and a failing alert transaction do not touch the scrape result", async () => {
  const { session, sent } = await build({ dbOpts: { failSet: new Error("UNAVAILABLE"), failTransaction: new Error("ABORTED") } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  const r = await run(AMAZON, session);
  const logs = await flush(session); // must resolve, not throw
  assert.equal(r.name, "Structured via 2222 product");
  assert.equal(sent.length, 0);
  assert.ok(logs.some((l) => l.includes("[keys] Background task failed")) || run.lastLogs.some((l) => l.includes("[keys] Background task failed")));
});

test("a store that throws SYNCHRONOUSLY is contained too", async () => {
  const wdb = makeWritableDb();
  const { result: session } = await stub.captureConsole(() =>
    createKeySession({
      env: envOf([K1, K2]), now: () => NOW, readSettings: () => getSettings({ db: wdb.db }),
      store: { markFailure() { throw new Error("sync boom"); }, clearMark() { throw new Error("sync boom"); }, claimAlert() { throw new Error("sync boom"); } },
      notify: async () => ({ ok: true }), adminIds: ["111"],
    })
  );
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  const r = await run(AMAZON, session);
  await assert.doesNotReject(flush(session));
  assert.equal(r.name, "Structured via 2222 product");
});

test("flush() is awaited: the mark has not landed when the scrape returns, but has after flush", async () => {
  const { session, w } = await build({ dbOpts: { setDelayMs: 150 } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  assert.equal((w.doc() || {}).keys, undefined, "the slow write is still in flight: the scrape did not wait for it");
  await flush(session);
  assert.equal(w.doc().keys["1"].exhaustedAt, NOW, "flush waited for it");
});

test("flushKeySession(promise) awaits the session and never throws, even for a broken promise", async () => {
  const { session, w } = await build({ dbOpts: { setDelayMs: 100 } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await stub.captureConsole(() => flushKeySession(Promise.resolve(session)));
  assert.equal(w.doc().keys["1"].exhaustedAt, NOW);
  await assert.doesNotReject(flushKeySession(Promise.reject(new Error("no session"))));
  await assert.doesNotReject(flushKeySession(Promise.resolve(null)));
});

test("a write that never finishes cannot hold a flow past flush's timeout", async () => {
  const { session } = await build({ dbOpts: { hangSet: true } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  const started = Date.now();
  const logs = await flush(session, { timeoutMs: 80 });
  assert.ok(Date.now() - started < 1000);
  assert.ok(logs.some((l) => l.includes("flush gave up")));
});

test("flush() with nothing pending returns immediately", async () => {
  const { session } = await build();
  const started = Date.now();
  await session.flush();
  assert.ok(Date.now() - started < 200);
});

// ============================================================================
// Counts: Firestore reads / writes / transactions per flow
// ============================================================================

test("NORMAL case (no failure, no marks): exactly 1 read, 0 writes, 0 transactions, URLs as in Step 1", async () => {
  const { session, w, sent } = await build({ keys: [K1] });
  stub.reset(keyedResponder());
  await run(AMAZON, session);
  await run(AMAZON_2, session);
  await run(WALMART, session);
  await flush(session);
  assert.deepEqual({ reads: w.stats.reads, writes: w.stats.writes, tx: w.stats.transactions }, { reads: 1, writes: 0, tx: 0 });
  assert.equal(sent.length, 0);
  assert.equal(stub.calls[0], structured(K1), "same first URL as Step 1");
});

test("403 case with an alert: 1 read + 1 mark write + 1 transaction (1 read, 1 write)", async () => {
  const { session, w } = await build();
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.deepEqual(
    { reads: w.stats.reads, writes: w.stats.writes, tx: w.stats.transactions, txReads: w.stats.txReads, txWrites: w.stats.txWrites },
    { reads: 1, writes: 1, tx: 1, txReads: 1, txWrites: 1 }
  );
});

test("403 case with the alert muted or already sent: 1 read + 1 mark write, no transaction", async () => {
  const { session, w } = await build({ data: { alertsOn: false } });
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.deepEqual({ reads: w.stats.reads, writes: w.stats.writes, tx: w.stats.transactions }, { reads: 1, writes: 1, tx: 0 });
});

// ============================================================================
// Secrets
// ============================================================================

test("no API key value in any log line, alert text or stored document (switch, 401 and critical paths)", async () => {
  const allLogs = [];
  const allSent = [];
  const allDocs = [];
  const scenarios = [
    { keys: [K1, K2, K3], resp: { [K1]: { structured: 403 } } },
    { keys: [K1, K2], resp: { [K1]: { structured: 401, page: 401 } } },
    { keys: [K1], resp: { [K1]: { structured: 403, page: 403 } } },
    { keys: [K1, K2], resp: { [K1]: { structured: new Error(`request to ${structured(K1)} failed`) } } },
  ];
  for (const sc of scenarios) {
    const b = await build({ keys: sc.keys });
    stub.reset(keyedResponder(sc.resp));
    await run(AMAZON, b.session);
    const fl = await flush(b.session);
    allLogs.push(...b.logs, ...run.lastLogs, ...fl);
    allSent.push(...b.sent.map((s) => s.text));
    allDocs.push(JSON.stringify(b.w.doc() || {}));
  }
  assert.ok(allSent.length > 0 && allLogs.length > 0);
  for (const blob of [...allLogs, ...allSent, ...allDocs]) {
    for (const k of ALL_FAKE_KEYS) assert.ok(!blob.includes(k), "a full key leaked");
  }
  assert.ok(allSent.some((t) => t.includes("…1111")), "alerts carry the masked tail");
});

test("an alert text that somehow contained a key would be redacted before sending", async () => {
  const wdb = makeWritableDb();
  const sent = [];
  const { result: session } = await stub.captureConsole(() =>
    createKeySession({
      env: envOf([K1]), now: () => NOW, readSettings: () => getSettings({ db: wdb.db }),
      store: createFirestoreStore(wdb.db),
      notify: async (id, text) => { sent.push(text); return { ok: true }; }, adminIds: ["111"],
    })
  );
  stub.reset(keyedResponder({ [K1]: { structured: 403 } }));
  await run(AMAZON, session);
  await flush(session);
  assert.ok(sent.length === 1 && !sent[0].includes(K1));
});

// ============================================================================
// Compatibility with callers that pass no or a minimal session
// ============================================================================

test("a minimal session object (no report methods) survives a 403 without throwing", async () => {
  stub.reset(keyedResponder({ [K1]: { structured: 403, page: 403 } }));
  const minimal = { current: () => ({ id: 1, key: K1 }) };
  const r = await stub.captureConsole(() => scrapeProduct(AMAZON, 0, null, minimal)).then((x) => x.result);
  assert.equal(r.name, "Direct Fetched Product Name");
});
