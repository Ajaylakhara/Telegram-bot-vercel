"use strict";
// STEP 8: the "🧪 Test scraper" button (st:test) in the settings menu handler: admin check,
// 60 s cooldown, background work, results message, report-only. Fake keys only.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const sf = require("./stubFetch"); // before anything that loads node-fetch
const { makeWritableDb } = require("./fakeDb");
const { getSettingsStrict, createFirestoreStore, defaultSettings } = require("../routing/lib/settingsStore");
const menu = require("../routing/lib/settingsMenu");

const { FAKE_KEY, FAKE_KEY_2, FAKE_KEY_3, ALL_FAKE_KEYS, captureConsole, makeResponse } = sf;
const NOW = 1_800_000_000_000;
const ENV = { ADMIN_USER_IDS: "111,222", SCRAPER_API_KEY: FAKE_KEY, SCRAPER_API_KEY_2: FAKE_KEY_2, SCRAPER_API_KEY_3: FAKE_KEY_3 };
const keyOf = (url) => ALL_FAKE_KEYS.find((k) => url.includes(k));
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

function setup({ data, env = ENV, dbOpts = {}, edit, send, runTest, waitUntil, testTimeoutMs } = {}) {
  const w = makeWritableDb({ data, ...dbOpts });
  const clock = { t: NOW };
  const calls = [];
  const bg = []; // promises handed to waitUntil
  const tg = {
    async answerCallbackQuery(id, text, alert) { calls.push({ m: "answer", id, text, alert }); },
    async editMessageText(chat, msgId, text, extra) { calls.push({ m: "edit", chat, msg: msgId, text, extra }); return edit ? edit() : { ok: true }; },
    async sendMessage(chat, text, extra) { calls.push({ m: "send", chat, text, extra }); return send ? send() : { ok: true }; },
  };
  const deps = {
    env,
    now: () => clock.t,
    readSettings: () => getSettingsStrict({ db: w.db, timeoutMs: 200 }),
    store: createFirestoreStore(w.db),
    tg,
    waitUntil: waitUntil || ((p) => { bg.push(p); }),
    testTimeoutMs: testTimeoutMs === undefined ? 1000 : testTimeoutMs,
  };
  if (runTest) deps.runTest = runTest;
  return { w, calls, deps, clock, bg, doc: w.doc };
}
const cq = (data, o = {}) => ({
  id: o.id || "cb1",
  data,
  from: { id: o.from === undefined ? 111 : o.from },
  message: { chat: { id: 111 }, message_id: 77 },
});
const zero = (ctx) => { sf.calls.length = 0; ctx.calls.length = 0; ctx.bg.length = 0; for (const k of Object.keys(ctx.w.stats)) if (typeof ctx.w.stats[k] === "number") ctx.w.stats[k] = 0; ctx.w.stats.sets.length = 0; ctx.w.stats.txSets.length = 0; };
/** Presses a button, waits for the background work, returns what happened. */
async function press(ctx, data, o) {
  zero(ctx);
  await menu.handleSettingsCallback(cq(data, o), ctx.deps);
  const answers = ctx.calls.filter((c) => c.m === "answer");
  assert.equal(answers.length, 1, `exactly one answer for ${data}`);
  const bgBefore = ctx.bg.length;
  await Promise.all(ctx.bg);
  return {
    answer: answers[0],
    edits: ctx.calls.filter((c) => c.m === "edit"),
    sends: ctx.calls.filter((c) => c.m === "send"),
    background: bgBefore,
    reads: ctx.w.stats.reads,
    writes: ctx.w.stats.writes,
    tx: ctx.w.stats.transactions,
    txWrites: ctx.w.stats.txWrites,
    fetches: sf.calls.length,
  };
}
const okAll = () => sf.reset(() => makeResponse(200, "ok"));

// ---------------------------------------------------------------------------------------
// The happy path and what one press costs
// ---------------------------------------------------------------------------------------

test("an admin presses Test scraper: ONE answer 'Testing...' (a toast), the work runs in the background, the menu message becomes the results", async () => {
  okAll();
  const ctx = setup();
  const r = await press(ctx, "st:test");
  assert.deepEqual([r.answer.text, r.answer.alert], ["Testing...", false]);
  assert.equal(r.background, 1, "handed to waitUntil exactly once");
  assert.equal(r.fetches, 3, "one request per configured key");
  assert.equal(r.edits.length, 1);
  assert.equal(r.edits[0].chat, 111);
  assert.equal(r.edits[0].msg, 77);
  assert.ok(r.edits[0].text.startsWith("🧪 Scraper test\n\n"));
  assert.deepEqual(r.edits[0].text.split("\n").filter((l) => /^Key \d/.test(l)), ["Key 1 …1111: OK", "Key 2 …2222: OK", "Key 3 …3333: OK"]);
  assert.deepEqual(r.edits[0].extra.reply_markup.inline_keyboard, [[{ text: "⬅️ Back", callback_data: "st:m" }]]);
  assert.equal(r.sends.length, 0);
});

test("the answer comes BEFORE the slow work: the callback is answered while the requests are still in flight", async () => {
  const release = [];
  sf.reset(() => new Promise((res) => release.push(() => res(makeResponse(200, "ok")))));
  const ctx = setup();
  zero(ctx);
  await menu.handleSettingsCallback(cq("st:test"), ctx.deps);
  assert.equal(ctx.calls.filter((c) => c.m === "answer").length, 1, "answered");
  assert.equal(ctx.calls.filter((c) => c.m === "edit").length, 0, "nothing shown yet");
  assert.equal(ctx.bg.length, 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sf.calls.length, 3, "requests are running in the background");
  release.forEach((f) => f());
  await Promise.all(ctx.bg);
  assert.equal(ctx.calls.filter((c) => c.m === "edit").length, 1);
});

test("Firestore per press: NO settings read, ONE transaction with ONE write (lastTestAt); a refused press: one transaction, no write", async () => {
  okAll();
  const ctx = setup({ data: { alertsOn: false, keyMode: "2" } });
  const first = await press(ctx, "st:test");
  assert.deepEqual([first.reads, first.writes, first.tx, first.txWrites], [0, 0, 1, 1]);
  assert.deepEqual(ctx.w.stats.txSets, [{ path: "botSettings/global", data: { lastTestAt: NOW }, merge: true }]);
  ctx.clock.t = NOW + 1000;
  sf.reset(() => makeResponse(200, "ok"));
  const second = await press(ctx, "st:test");
  assert.deepEqual([second.reads, second.writes, second.tx, second.txWrites], [0, 0, 1, 0]);
  assert.equal(second.fetches, 0);
});

// ---------------------------------------------------------------------------------------
// Cooldown
// ---------------------------------------------------------------------------------------

test("cooldown: 59.9 s after a run the press is refused ('Test ran 59 s ago. Try again in 1 s.'), runs nothing, 60 s allows it", async () => {
  okAll();
  const ctx = setup();
  await press(ctx, "st:test");
  ctx.clock.t = NOW + 59_900;
  sf.reset(() => makeResponse(200, "ok"));
  const refused = await press(ctx, "st:test");
  assert.deepEqual([refused.answer.text, refused.answer.alert], ["Test ran 59 s ago. Try again in 1 s.", true]);
  assert.equal(refused.fetches, 0);
  assert.equal(refused.edits.length + refused.sends.length, 0, "the menu is left alone");
  assert.equal(refused.background, 0);
  assert.equal(ctx.doc().lastTestAt, NOW, "a refusal does not move the clock");

  ctx.clock.t = NOW + 60_000;
  const allowed = await press(ctx, "st:test");
  assert.deepEqual([allowed.answer.text, allowed.answer.alert], ["Testing...", false]);
  assert.equal(allowed.fetches, 3);
  assert.equal(ctx.doc().lastTestAt, NOW + 60_000);
});

test("cooldown wording: 'Test ran X s ago. Try again in Y s.' for 0, 1, 30 and 45 s", async () => {
  okAll();
  const ctx = setup();
  await press(ctx, "st:test");
  for (const [ago, x, y] of [[0, 0, 60], [1000, 1, 59], [30_000, 30, 30], [45_500, 45, 15]]) {
    ctx.clock.t = NOW + ago;
    const r = await press(ctx, "st:test");
    assert.equal(r.answer.text, `Test ran ${x} s ago. Try again in ${y} s.`, `at ${ago} ms`);
    assert.equal(r.answer.alert, true);
    assert.ok(r.answer.text.length < 200);
  }
});

test("cooldown is GLOBAL: a second admin is refused after the first admin's run", async () => {
  okAll();
  const ctx = setup();
  await press(ctx, "st:test", { from: 111 });
  ctx.clock.t = NOW + 10_000;
  const r = await press(ctx, "st:test", { from: 222 });
  assert.equal(r.answer.text, "Test ran 10 s ago. Try again in 50 s.");
  assert.equal(r.fetches, 0);
});

test("two admins pressing at the same moment: exactly ONE test runs", async () => {
  okAll();
  const ctx = setup();
  zero(ctx);
  await Promise.all([
    menu.handleSettingsCallback(cq("st:test", { from: 111, id: "a" }), ctx.deps),
    menu.handleSettingsCallback(cq("st:test", { from: 222, id: "b" }), ctx.deps),
  ]);
  await Promise.all(ctx.bg);
  const answers = ctx.calls.filter((c) => c.m === "answer");
  assert.equal(answers.length, 2, "each press answered once");
  assert.equal(answers.filter((a) => a.text === "Testing...").length, 1);
  assert.equal(answers.filter((a) => /^Test ran 0 s ago\. Try again in 60 s\.$/.test(a.text) && a.alert).length, 1);
  assert.equal(sf.calls.length, 3, "one run = one request per key");
  assert.equal(ctx.calls.filter((c) => c.m === "edit").length, 1);
  assert.equal(ctx.w.stats.txWrites, 1);
});

test("the cooldown is not used up by a press that does not run: no keys, a non-admin, stale data", async () => {
  okAll();
  const none = setup({ env: { ADMIN_USER_IDS: "111" } });
  const r = await press(none, "st:test");
  assert.deepEqual([r.answer.text, r.answer.alert], ["No ScraperAPI key is configured. Set SCRAPER_API_KEY in Vercel.", true]);
  assert.deepEqual([r.tx, r.writes, r.reads, r.fetches], [0, 0, 0, 0], "no claim, no read, no request");
  assert.equal(none.doc(), undefined, "nothing written at all");
  assert.equal(r.edits.length + r.sends.length, 0);
});

// ---------------------------------------------------------------------------------------
// Who may press, and what is accepted
// ---------------------------------------------------------------------------------------

test("a non-admin is refused: alert, no claim, no request, no edit (also with ADMIN_USER_IDS empty)", async () => {
  okAll();
  const ctx = setup();
  const r = await press(ctx, "st:test", { from: 999 });
  assert.deepEqual([r.answer.text, r.answer.alert], ["Admins only.", true]);
  assert.deepEqual([r.tx, r.writes, r.reads, r.fetches, r.edits.length, r.background], [0, 0, 0, 0, 0, 0]);
  const empty = setup({ env: { ...ENV, ADMIN_USER_IDS: "" } });
  const e = await press(empty, "st:test", { from: 111 });
  assert.equal(e.answer.text, "No admins configured (ADMIN_USER_IDS is empty).");
  assert.deepEqual([e.tx, e.fetches], [0, 0]);
  const nobody = await (async () => {
    zero(ctx);
    await menu.handleSettingsCallback({ id: "x", data: "st:test", message: { chat: { id: 111 }, message_id: 1 } }, ctx.deps);
    return ctx.calls.filter((c) => c.m === "answer");
  })();
  assert.equal(nobody.length, 1);
  assert.equal(nobody[0].text, "Admins only.", "a press without a sender is refused");
});

test("stale or unknown data next to st:test is 'Menu outdated': nothing claimed, nothing run", async () => {
  okAll();
  const ctx = setup();
  for (const data of ["st:test:1", "st:tes", "st:test ", " st:test", "st:TEST", "st:test2", "st:testing", "test", undefined, 42]) {
    const r = await press(ctx, data);
    assert.deepEqual([r.answer.text, r.answer.alert], ["Menu outdated, send /settings", true], String(data));
    assert.deepEqual([r.tx, r.fetches, r.edits.length], [0, 0, 0]);
  }
  assert.equal(menu.parseCallback("st:test").action, "test");
  assert.equal(ctx.doc(), undefined);
});

test("a press whose message is gone is 'Menu outdated' (nothing to edit with the results)", async () => {
  okAll();
  const ctx = setup();
  zero(ctx);
  await menu.handleSettingsCallback({ id: "x", data: "st:test", from: { id: 111 } }, ctx.deps);
  const a = ctx.calls.filter((c) => c.m === "answer");
  assert.deepEqual([a[0].text, a[0].alert], ["Menu outdated, send /settings", true]);
  assert.equal(sf.calls.length, 0);
});

// ---------------------------------------------------------------------------------------
// Pause and tiers do not matter
// ---------------------------------------------------------------------------------------

test("the test works while the bot is PAUSED", async () => {
  okAll();
  const ctx = setup({ data: { paused: true, pausedAt: NOW - 5000 } });
  const r = await press(ctx, "st:test");
  assert.equal(r.answer.text, "Testing...");
  assert.equal(r.fetches, 3);
  assert.ok(r.edits[0].text.includes("Key 1 …1111: OK"));
  assert.equal(ctx.doc().paused, true, "still paused");
  assert.equal(ctx.doc().pausedAt, NOW - 5000, "pausedAt untouched");
});

test("tiers do not apply: with every tier off the test is identical", async () => {
  okAll();
  const tiers = { structured: false, upcitemdb: false, scraperPage: false, direct: false };
  const ctx = setup({ data: { tiers } });
  const r = await press(ctx, "st:test");
  assert.equal(r.fetches, 3);
  assert.equal(r.reads, 0, "the settings document is never read for the test");
  assert.deepEqual(ctx.doc().tiers, tiers);
});

// ---------------------------------------------------------------------------------------
// Result mapping through the whole path
// ---------------------------------------------------------------------------------------

test("end to end: OK / exhausted / invalid on three keys, then rate limited, timeout and network error", async () => {
  const ctx = setup({ testTimeoutMs: 60 });
  const run = async (responder) => {
    sf.reset(responder);
    ctx.clock.t += 60_000;
    const { result } = await captureConsole(() => press(ctx, "st:test"));
    return result.edits[0].text.split("\n").filter((l) => /^Key \d/.test(l));
  };
  assert.deepEqual(await run((u) => makeResponse({ [FAKE_KEY]: 200, [FAKE_KEY_2]: 403, [FAKE_KEY_3]: 401 }[keyOf(u)], "")), [
    "Key 1 …1111: OK",
    "Key 2 …2222: exhausted (403)",
    "Key 3 …3333: invalid (401)",
  ]);
  assert.deepEqual(await run((u) => makeResponse({ [FAKE_KEY]: 429, [FAKE_KEY_2]: 404, [FAKE_KEY_3]: 500 }[keyOf(u)], "")), [
    "Key 1 …1111: rate limited (429)",
    "Key 2 …2222: OK",
    "Key 3 …3333: error (HTTP 500)",
  ]);
  assert.deepEqual(await run((u) => (keyOf(u) === FAKE_KEY ? new Promise(() => {}) : keyOf(u) === FAKE_KEY_2 ? Promise.reject(new Error("socket hang up " + u)) : makeResponse(200, ""))), [
    "Key 1 …1111: error or timeout",
    "Key 2 …2222: error or timeout",
    "Key 3 …3333: OK",
  ]);
});

test("only the keys that are configured are tested (here Key 2 only)", async () => {
  okAll();
  const ctx = setup({ env: { ADMIN_USER_IDS: "111", SCRAPER_API_KEY_2: FAKE_KEY_2 } });
  const r = await press(ctx, "st:test");
  assert.equal(r.fetches, 1);
  assert.ok(sf.calls[0].includes(FAKE_KEY_2));
  assert.deepEqual(r.edits[0].text.split("\n").filter((l) => /^Key \d/.test(l)), ["Key 2 …2222: OK"]);
});

// ---------------------------------------------------------------------------------------
// REPORT ONLY: no marks, no clears, no alerts, no usage
// ---------------------------------------------------------------------------------------

test("report only: a 403 and a 401 write NO mark, a working key CLEARS no mark, no alert is sent, only lastTestAt is written", async () => {
  const marks = {
    "1": { exhaustedAt: NOW - 3600000, lastError: "403", lastOkAt: null }, // marked, but the test says OK: must stay marked
    "2": { exhaustedAt: null, lastError: null, lastOkAt: null },          // unmarked, but the test says 403: must stay unmarked
    "3": { exhaustedAt: null, lastError: null, lastOkAt: null },
  };
  const data = { keyMode: "2", failover: false, alertsOn: true, paused: false, pausedAt: null, keys: marks, lastAlertAt: 123, lastCriticalAlertAt: 456, tiers: { structured: true, upcitemdb: true, scraperPage: true, direct: true } };
  const ctx = setup({ data });
  sf.reset((u) => makeResponse({ [FAKE_KEY]: 200, [FAKE_KEY_2]: 403, [FAKE_KEY_3]: 401 }[keyOf(u)], ""));
  const before = ctx.doc();
  const r = await press(ctx, "st:test");
  assert.equal(r.sends.length, 0, "no message to anyone: no alert");
  assert.deepEqual(ctx.doc(), { ...before, lastTestAt: NOW }, "the document is unchanged except lastTestAt");
  assert.equal(ctx.w.stats.writes, 0, "no plain set: no mark, no clear, no lastOkAt");
  assert.equal(ctx.w.stats.txSets.length, 1);
  assert.deepEqual(Object.keys(ctx.w.stats.txSets[0].data), ["lastTestAt"]);
  assert.ok(r.edits[0].text.includes("Key 2 …2222: exhausted (403)"));
});

test("report only, by construction: the menu's test path never calls markFailure, clearMark, claimAlert, saveSettings or any alert", async () => {
  okAll();
  const ctx = setup();
  const called = [];
  const store = createFirestoreStore(ctx.w.db);
  ctx.deps.store = new Proxy(store, { get: (t, p) => (typeof t[p] === "function" ? (...a) => { called.push(String(p)); return t[p](...a); } : t[p]) });
  await press(ctx, "st:test");
  assert.deepEqual(called, ["claimTest"], "the only store call is the cooldown claim");
  // and statically: the test branch of the handler uses no other store method
  const src = read("routing/lib/settingsMenu.js");
  const branch = src.slice(src.indexOf('if (act.action === "test")'), src.indexOf("// A key that is not configured can never be selected"));
  assert.ok(branch.length > 500);
  assert.ok(!/markFailure|clearMark|claimAlert|saveSettings|sendToAdmins|usage|readSettings/.test(branch), "test branch touches nothing else");
  assert.ok(/d\.store\.claimTest\(/.test(branch));
});

// ---------------------------------------------------------------------------------------
// Failures never throw, never claim without running, never leak a key
// ---------------------------------------------------------------------------------------

test("cooldown check fails (Firestore down): alert 'Couldn't start the test, try again', NOTHING runs (fail closed)", async () => {
  okAll();
  const ctx = setup({ dbOpts: { failTransaction: new Error("UNAVAILABLE") } });
  const { result: r } = await captureConsole(() => press(ctx, "st:test"));
  assert.deepEqual([r.answer.text, r.answer.alert], ["Couldn't start the test, try again", true]);
  assert.deepEqual([r.fetches, r.edits.length, r.background, r.writes], [0, 0, 0, 0]);
  const none = setup({ env: ENV });
  none.deps.store = createFirestoreStore(null);
  const { result: n } = await captureConsole(() => press(none, "st:test"));
  assert.equal(n.answer.text, "Couldn't start the test, try again");
  assert.equal(n.fetches, 0);
});

test("background work fails (the runner throws, even with a key in the message): the message becomes 'Test failed, try again', nothing throws, nothing leaks", async () => {
  const ctx = setup({ runTest: async () => { throw new Error(`boom api_key=${FAKE_KEY} ${FAKE_KEY_2}`); } });
  const { result: r, logs } = await captureConsole(() => press(ctx, "st:test"));
  assert.equal(r.answer.text, "Testing...");
  assert.equal(r.edits.length, 1);
  assert.equal(r.edits[0].text, "Test failed, try again");
  assert.deepEqual(r.edits[0].extra.reply_markup.inline_keyboard, [[{ text: "⬅️ Back", callback_data: "st:m" }]]);
  const all = logs.join("\n") + JSON.stringify(ctx.calls);
  for (const k of ALL_FAKE_KEYS) assert.ok(!all.includes(k), "no full key in logs or messages");
  assert.ok(logs.some((l) => /Scraper test failed/.test(l)), "the failure is logged");
});

test("the background promise NEVER rejects: even when showing the result fails (edit throws, send throws)", async () => {
  okAll();
  const ctx = setup({ edit: () => { throw new Error("edit failed " + FAKE_KEY); }, send: () => { throw new Error("send failed " + FAKE_KEY); } });
  zero(ctx);
  const { logs } = await captureConsole(async () => {
    await menu.handleSettingsCallback(cq("st:test"), ctx.deps);
    await assert.doesNotReject(Promise.all(ctx.bg));
  });
  for (const k of ALL_FAKE_KEYS) assert.ok(!logs.join("\n").includes(k));
});

test("when the edit fails the results are re-sent as a new message; 'message is not modified' is quiet", async () => {
  okAll();
  const failing = setup({ edit: () => ({ ok: false, description: "Bad Request: message to edit not found" }) });
  const r = await press(failing, "st:test");
  assert.equal(r.sends.length, 1);
  assert.ok(r.sends[0].text.includes("Key 1 …1111: OK"));
  const quiet = setup({ edit: () => ({ ok: false, description: "Bad Request: message is not modified" }) });
  const q = await press(quiet, "st:test");
  assert.equal(q.sends.length, 0);
});

test("no waitUntil hook available (it throws): the work is finished inside the call instead, nothing is lost", async () => {
  okAll();
  const ctx = setup({ waitUntil: () => { throw new Error("no runtime"); } });
  zero(ctx);
  await menu.handleSettingsCallback(cq("st:test"), ctx.deps);
  assert.equal(ctx.calls.filter((c) => c.m === "edit").length, 1);
  assert.equal(sf.calls.length, 3);
});

// ---------------------------------------------------------------------------------------
// Plain text, no key anywhere
// ---------------------------------------------------------------------------------------

test("everything sent is plain text (no parse_mode) and no full key appears in any answer, edit, log or stored document", async () => {
  const ctx = setup({ testTimeoutMs: 60 });
  const { logs } = await captureConsole(async () => {
    sf.reset((u) => { const k = keyOf(u); if (k === FAKE_KEY) throw new Error("ECONNRESET " + u); if (k === FAKE_KEY_2) return makeResponse(403, ""); return new Promise(() => {}); });
    await press(ctx, "st:test");
    ctx.clock.t += 5_000;
    await press(ctx, "st:test"); // refused
    await press(ctx, "st:test", { from: 999 }); // non-admin
  });
  const all = JSON.stringify(ctx.calls) + logs.join("\n") + JSON.stringify(ctx.doc() || {});
  for (const k of ALL_FAKE_KEYS) assert.ok(!all.includes(k), "no full key");
  for (const c of ctx.calls) assert.ok(!c.extra || !("parse_mode" in c.extra), "no parse_mode");
  for (const c of ctx.calls.filter((c) => c.m === "answer")) assert.ok(!c.text || c.text.length < 200);
});

test("the main menu has the row between Pause and Close, and its button is plain data under 64 bytes", () => {
  const v = menu.renderMain({ ...defaultSettings() }, ENV, NOW);
  const rows = v.reply_markup.inline_keyboard;
  assert.deepEqual(rows.map((r) => r[0].callback_data), ["st:ks", "st:f:0", "st:a:0", "st:p:1", "st:test", "st:x"]);
  assert.deepEqual(rows[4], [{ text: "🧪 Test scraper", callback_data: "st:test" }]);
  assert.ok(Buffer.byteLength("st:test") < 64);
  assert.ok(!("parse_mode" in v));
  // the TEXT of the menu did not change
  assert.ok(!v.text.includes("Test scraper"));
});
