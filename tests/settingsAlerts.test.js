"use strict";
// STEP 6: the Admin alerts toggle (st:a:1 / st:a:0), the alertsOn whitelist entry, and keyWarnings()
// (pinned key that cannot work while failover is OFF). Menu only: nothing here touches scraper.js
// or the flows. All keys are fake strings.

const test = require("node:test");
const assert = require("node:assert/strict");
const { FAKE_KEY, FAKE_KEY_2, FAKE_KEY_3, ALL_FAKE_KEYS, captureConsole } = require("./stubFetch");
const { makeWritableDb, makeFakeDb } = require("./fakeDb");
const { getSettings, getSettingsStrict, createFirestoreStore, defaultSettings } = require("../routing/lib/settingsStore");
const { EXHAUSTED_TTL_MS, createKeySession } = require("../routing/lib/scraperKeys");
const menu = require("../routing/lib/settingsMenu");

const NOW = 1_800_000_000_000;
const HOUR = 3600000;
const ENV = { ADMIN_USER_IDS: "111,222", SCRAPER_API_KEY: FAKE_KEY, SCRAPER_API_KEY_2: FAKE_KEY_2, SCRAPER_API_KEY_3: FAKE_KEY_3 };
const ENV_TWO = { ADMIN_USER_IDS: "111", SCRAPER_API_KEY: FAKE_KEY, SCRAPER_API_KEY_2: FAKE_KEY_2 }; // slot 3 missing
const ENV_ONE = { ADMIN_USER_IDS: "111", SCRAPER_API_KEY: FAKE_KEY };

const settingsWith = (patch = {}) => ({ ...defaultSettings(), ...patch });
const mark = (id, ago, code = "403") => ({
  keys: { ...defaultSettings().keys, [id]: { exhaustedAt: NOW - ago, lastError: code, lastOkAt: null } },
});
const labels = (v) => v.reply_markup.inline_keyboard.flat().map((b) => b.text);
const datas = (v) => v.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
const alertsButton = (v) => v.reply_markup.inline_keyboard.flat().find((b) => b.text.startsWith("🔔"));

// ---------- harness (same shape as settingsMenu.test.js) ----------
function setup({ data, env = ENV, dbOpts = {}, edit, readSettings } = {}) {
  const w = makeWritableDb({ data, ...dbOpts });
  const calls = [];
  const tg = {
    async answerCallbackQuery(id, text, alert) { calls.push({ m: "answer", id, text, alert }); },
    async editMessageText(chat, msgId, text, extra) {
      calls.push({ m: "edit", chat, msg: msgId, text, extra });
      return edit ? edit() : { ok: true };
    },
    async sendMessage(chat, text, extra) { calls.push({ m: "send", chat, text, extra }); return { ok: true }; },
  };
  const deps = {
    env,
    now: () => NOW,
    readSettings: readSettings || (() => getSettingsStrict({ db: w.db, timeoutMs: 200 })),
    store: createFirestoreStore(w.db),
    tg,
  };
  return { w, calls, deps, doc: w.doc };
}
const cq = (data, o = {}) => ({
  id: "cb1",
  data,
  from: { id: o.from === undefined ? 111 : o.from },
  message: { chat: { id: 111 }, message_id: 77 },
});
async function press(ctx, data, o) {
  ctx.calls.length = 0;
  ctx.w.stats.reads = 0;
  ctx.w.stats.writes = 0;
  await menu.handleSettingsCallback(cq(data, o), ctx.deps);
  const answers = ctx.calls.filter((c) => c.m === "answer");
  assert.equal(answers.length, 1, `exactly one answer for ${data}`);
  return {
    answer: answers[0],
    edits: ctx.calls.filter((c) => c.m === "edit"),
    sends: ctx.calls.filter((c) => c.m === "send"),
    reads: ctx.w.stats.reads,
    writes: ctx.w.stats.writes,
  };
}
const shownMarkup = (r) => ({ reply_markup: r.edits[0].extra.reply_markup });

// ---------------------------------------------------------------------------------------
// Whitelist (saveSettings)
// ---------------------------------------------------------------------------------------

test("saveSettings accepts alertsOn true/false: merge write with updatedBy/updatedAt, on a missing document too", async () => {
  const w = makeWritableDb();
  const s = createFirestoreStore(w.db);
  await s.saveSettings({ alertsOn: false }, 111, 5000);
  assert.deepEqual(w.doc(), { alertsOn: false, updatedBy: 111, updatedAt: 5000 });
  await s.saveSettings({ alertsOn: true }, 222, 6000);
  assert.deepEqual(w.doc(), { alertsOn: true, updatedBy: 222, updatedAt: 6000 });
  assert.ok(w.stats.sets.every((x) => x.merge === true));
  assert.equal(w.stats.transactions, 0);
});

test("saveSettings with alertsOn leaves marks, tiers, paused and the alert timestamps alone", async () => {
  const w = makeWritableDb({ data: { keys: { "1": { exhaustedAt: 1, lastError: "403" } }, paused: true, tiers: { direct: false }, lastAlertAt: 9, lastCriticalAlertAt: 8, lastTestAt: 7 } });
  await createFirestoreStore(w.db).saveSettings({ alertsOn: false }, 1, 2);
  const d = w.doc();
  assert.deepEqual(d.keys["1"], { exhaustedAt: 1, lastError: "403" });
  assert.equal(d.paused, true);
  assert.deepEqual(d.tiers, { direct: false });
  assert.deepEqual([d.lastAlertAt, d.lastCriticalAlertAt, d.lastTestAt], [9, 8, 7]);
});

test("whitelist is STILL strict: paused, tiers, keys, lastTestAt, alert timestamps, updatedBy/At and non-booleans are refused", async () => {
  const w = makeWritableDb();
  const s = createFirestoreStore(w.db);
  const bad = [
    { paused: true }, { paused: false }, { tiers: { direct: false } }, { tiers: {} }, { keys: { "1": { exhaustedAt: null } } },
    { lastTestAt: 1 }, { lastAlertAt: 1 }, { lastCriticalAlertAt: 1 }, { updatedBy: 1 }, { updatedAt: 1 },
    { alertsOn: "false" }, { alertsOn: 1 }, { alertsOn: 0 }, { alertsOn: null }, { alertsOn: undefined }, { alertsOn: [] }, { alertsOn: {} },
    { alertsOn: false, paused: true }, { alertsOn: false, tiers: { direct: false } }, { alertsOn: false, anything: 1 },
    { tokens: "x" }, { SCRAPER_API_KEY: FAKE_KEY },
  ];
  for (const patch of bad) await assert.rejects(() => s.saveSettings(patch, 1, 1), Error, JSON.stringify(patch));
  assert.equal(w.stats.writes, 0, "a refused patch writes nothing, not even its valid part");
  assert.equal(w.doc(), undefined);
});

// ---------------------------------------------------------------------------------------
// Callback data
// ---------------------------------------------------------------------------------------

test("parseCallback: st:a:1 and st:a:0 are absolute; everything else is unknown", () => {
  assert.deepEqual(menu.parseCallback("st:a:1"), { action: "alerts", value: true });
  assert.deepEqual(menu.parseCallback("st:a:0"), { action: "alerts", value: false });
  for (const bad of ["st:a", "st:a:", "st:a:2", "st:a:on", "st:a:true", "st:a:-1", "st:a:11", "st:A:1", "st:a:1 ", " st:a:1", "st:a:1:0", "st:al:1", "st:a:1\n"]) {
    assert.equal(menu.parseCallback(bad), null, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------------------
// Rendering: the new row
// ---------------------------------------------------------------------------------------

// CHANGED IN STEP 7 (menu cleanup 1): the BUTTON is now just "🔔 Admin alerts: ON/OFF". The full
// explanation (OFF mutes per-key alerts only; the all-keys-exhausted alert is always sent) stays in
// the body text, which is still asserted below.
test("main menu: 'Admin alerts' row is short; the body says OFF mutes per-key only and the all-keys-exhausted alert is always sent", () => {
  for (const alertsOn of [true, false]) {
    const v = menu.renderMain(settingsWith({ alertsOn }), ENV, NOW);
    const b = alertsButton(v);
    assert.equal(b.text, `🔔 Admin alerts: ${alertsOn ? "ON" : "OFF"}`);
    assert.equal(b.callback_data, alertsOn ? "st:a:0" : "st:a:1", "absolute target, never a toggle");
    assert.ok(v.text.includes(`Admin alerts: ${alertsOn ? "ON" : "OFF"}`));
    assert.ok(v.text.includes('OFF mutes per-key alerts only. The "all keys exhausted" alert is always sent.'));
    assert.ok(v.text.includes(`Tap the alerts button to turn it ${alertsOn ? "OFF" : "ON"}.`));
  }
});

test("main menu: a settings object without alertsOn (old document) shows Admin alerts ON, the default", () => {
  const s = settingsWith();
  delete s.alertsOn;
  assert.ok(menu.renderMain(s, ENV, NOW).text.includes("Admin alerts: ON"));
});

// CHANGED IN STEP 7: the Pause bot row sits between alerts and close.
// CHANGED IN STEP 8: the Test scraper row (st:test) sits between pause and close.
test("main menu row order: key, failover, alerts, pause, test, close; every callback_data under 64 bytes and known", () => {
  for (const s of [settingsWith(), settingsWith({ alertsOn: false, failover: false, keyMode: "2", ...mark("2", HOUR) })]) {
    const v = menu.renderMain(s, ENV, NOW);
    assert.deepEqual(datas(v).map((d) => d.split(":").slice(0, 2).join(":")), ["st:ks", "st:f", "st:a", "st:p", "st:test", "st:x"]);
    for (const d of datas(v)) {
      assert.ok(Buffer.byteLength(d, "utf8") <= 64);
      assert.notEqual(menu.parseCallback(d), null);
    }
  }
});

test("key submenu is BYTE-IDENTICAL to Step 5 when no warning applies (golden text and keyboard)", () => {
  const v = menu.renderKeys(settingsWith(), ENV, NOW);
  assert.equal(
    v.text,
    "🔑 Scraper key\n\nChoose which ScraperAPI key the bot uses. ✓ marks the current choice.\nAuto uses the lowest-numbered key that is not exhausted."
  );
  assert.deepEqual(labels(v), ["✓ Auto", "1 …1111 ok", "2 …2222 ok", "3 …3333 ok", "⬅️ Back"]);
  assert.deepEqual(datas(v), ["st:k:auto", "st:k:1", "st:k:2", "st:k:3", "st:m"]);
  // alerts and failover do not change the submenu at all unless a warning applies
  for (const s of [settingsWith({ alertsOn: false }), settingsWith({ failover: false }), settingsWith({ keyMode: "2", failover: true, ...mark("2", HOUR) })]) {
    assert.ok(!menu.renderKeys(s, ENV, NOW).text.includes("⚠️"));
  }
});

test("main menu without a warning has no warning line at all", () => {
  const v = menu.renderMain(settingsWith({ failover: false, keyMode: "2" }), ENV, NOW); // pinned, usable, failover OFF
  assert.ok(!v.text.includes("⚠️"));
  assert.ok(!v.text.includes("Warning"));
});

// ---------------------------------------------------------------------------------------
// keyWarnings(): the full matrix
// ---------------------------------------------------------------------------------------

test("keyWarnings MATRIX: only failover OFF + a pinned key that is exhausted, invalid or not configured", () => {
  // status of the pinned slot -> settings patch building that status (env has keys 1 and 2; slot 3 is missing)
  const statuses = {
    ok: { slot: "2", keys: {}, expect: null },
    "expired mark": { slot: "2", keys: mark("2", EXHAUSTED_TTL_MS + 1).keys, expect: null },
    "mark exactly at the TTL": { slot: "2", keys: mark("2", EXHAUSTED_TTL_MS).keys, expect: null },
    "exhausted (403)": { slot: "2", keys: mark("2", HOUR).keys, expect: "exhausted" },
    "exhausted, 1 ms before the TTL": { slot: "2", keys: mark("2", EXHAUSTED_TTL_MS - 1).keys, expect: "exhausted" },
    "exhausted, lastError missing": { slot: "2", keys: { ...defaultSettings().keys, "2": { exhaustedAt: NOW - HOUR, lastError: null, lastOkAt: null } }, expect: "exhausted" },
    "invalid (401)": { slot: "2", keys: mark("2", HOUR, "401").keys, expect: "invalid" },
    "invalid but expired": { slot: "2", keys: mark("2", EXHAUSTED_TTL_MS + 5, "401").keys, expect: null },
    "not configured": { slot: "3", keys: {}, expect: "not-configured" },
    "not configured, with a stale mark": { slot: "3", keys: mark("3", HOUR).keys, expect: "not-configured" },
    "another key is exhausted, the pinned one is fine": { slot: "2", keys: mark("1", HOUR).keys, expect: null },
    "another key is invalid, the pinned one is fine": { slot: "1", keys: mark("2", HOUR, "401").keys, expect: null },
  };
  let cases = 0;
  for (const failover of [true, false]) {
    for (const [name, st] of Object.entries(statuses)) {
      const s = settingsWith({ keyMode: st.slot, failover, keys: st.keys });
      const w = menu.keyWarnings(s, require("../routing/lib/scraperKeys").loadKeys(ENV_TWO), NOW);
      const want = failover === false ? st.expect : null;
      assert.deepEqual(w.map((x) => x.kind), want ? [want] : [], `failover=${failover}, ${name}`);
      cases += 1;
    }
    // Auto never warns, whatever the marks say (it always fails over)
    for (const keys of [{}, mark("1", HOUR).keys, { ...mark("1", HOUR).keys, ...mark("2", HOUR, "401").keys }]) {
      const s = settingsWith({ keyMode: "auto", failover, keys: { ...defaultSettings().keys, ...keys } });
      assert.deepEqual(menu.keyWarnings(s, require("../routing/lib/scraperKeys").loadKeys(ENV_TWO), NOW), [], `auto, failover=${failover}`);
      cases += 1;
    }
  }
  assert.equal(cases, 30);
});

test("keyWarnings is pure and total: no I/O, same answer twice, junk input gives no warning", () => {
  const { loadKeys } = require("../routing/lib/scraperKeys");
  const s = settingsWith({ keyMode: "2", failover: false, ...mark("2", HOUR) });
  assert.deepEqual(menu.keyWarnings(s, loadKeys(ENV), NOW), menu.keyWarnings(s, loadKeys(ENV), NOW));
  assert.deepEqual(menu.keyWarnings(null, [], NOW), []);
  assert.deepEqual(menu.keyWarnings(undefined, [], NOW), []);
  assert.deepEqual(menu.keyWarnings(settingsWith({ keyMode: "9", failover: false }), loadKeys(ENV), NOW), []);
  assert.deepEqual(menu.keyWarnings(settingsWith({ keyMode: "2", failover: "no" }), loadKeys(ENV), NOW), [], "only a real boolean false counts as OFF");
  assert.ok(Object.isFrozen(s) === false, "inputs are not mutated or frozen by the call");
});

test("keyWarnings wording: says what will happen, names the env var, shows only the masked tail", () => {
  const { loadKeys } = require("../routing/lib/scraperKeys");
  const ex = menu.keyWarnings(settingsWith({ keyMode: "2", failover: false, ...mark("2", HOUR) }), loadKeys(ENV), NOW)[0];
  assert.equal(ex.text, "⚠️ Warning: Key 2 …2222 is pinned and exhausted (5h left), and failover is OFF. All ScraperAPI calls will fail and the fallback tiers will be used.");
  const inv = menu.keyWarnings(settingsWith({ keyMode: "2", failover: false, ...mark("2", HOUR, "401") }), loadKeys(ENV), NOW)[0];
  assert.equal(inv.text, "⚠️ Warning: Key 2 …2222 is pinned and invalid (check SCRAPER_API_KEY_2), and failover is OFF. All ScraperAPI calls will fail and the fallback tiers will be used.");
  const nc = menu.keyWarnings(settingsWith({ keyMode: "3", failover: false }), loadKeys(ENV_TWO), NOW)[0];
  assert.equal(nc.text, "⚠️ Warning: Key 3 is pinned but not configured (set SCRAPER_API_KEY_3) and failover is OFF. No ScraperAPI call will be made and the fallback tiers will be used.");
  for (const w of [ex, inv, nc]) {
    assert.ok(w.toast.length <= 200, `toast too long (${w.toast.length})`);
    assert.ok(w.toast.startsWith("⚠️ Key "));
    for (const k of ALL_FAKE_KEYS) assert.ok(!w.text.includes(k) && !w.toast.includes(k));
  }
  assert.equal(ex.toast, "⚠️ Key 2 is exhausted and failover is OFF: all ScraperAPI calls will fail, the fallback tiers will be used.");
});

test("warning appears in BOTH the main menu and the key submenu, and only when it applies", () => {
  const bad = settingsWith({ keyMode: "2", failover: false, ...mark("2", HOUR) });
  for (const v of [menu.renderMain(bad, ENV, NOW), menu.renderKeys(bad, ENV, NOW)]) {
    assert.equal((v.text.match(/⚠️ Warning:/g) || []).length, 1);
    assert.ok(v.text.includes("All ScraperAPI calls will fail and the fallback tiers will be used."));
  }
  const fine = settingsWith({ keyMode: "2", failover: true, ...mark("2", HOUR) });
  for (const v of [menu.renderMain(fine, ENV, NOW), menu.renderKeys(fine, ENV, NOW)]) assert.ok(!v.text.includes("Warning"));
  // the not-configured variant (hand-edited keyMode)
  const nc = settingsWith({ keyMode: "3", failover: false });
  for (const v of [menu.renderMain(nc, ENV_TWO, NOW), menu.renderKeys(nc, ENV_TWO, NOW)]) {
    assert.ok(v.text.includes("Key 3 is pinned but not configured (set SCRAPER_API_KEY_3)"));
  }
});

test("a warning changes the text only: same buttons, same callback_data", () => {
  const bad = settingsWith({ keyMode: "2", failover: false, ...mark("2", HOUR) });
  const same = settingsWith({ keyMode: "2", failover: false });
  assert.deepEqual(datas(menu.renderKeys(bad, ENV, NOW)), datas(menu.renderKeys(same, ENV, NOW)));
  assert.deepEqual(datas(menu.renderMain(bad, ENV, NOW)), datas(menu.renderMain(same, ENV, NOW)));
});

// ---------------------------------------------------------------------------------------
// Pressing st:a:1 / st:a:0
// ---------------------------------------------------------------------------------------

test("st:a:0: writes ONLY alertsOn, updatedBy, updatedAt (merge), shows the main menu with alerts OFF, toast 'Saved'", async () => {
  const ctx = setup({ data: { keyMode: "2", failover: false } });
  const r = await press(ctx, "st:a:0", { from: 222 });
  assert.deepEqual([r.reads, r.writes], [1, 1]);
  assert.deepEqual(ctx.w.stats.sets[0].data, { alertsOn: false, updatedBy: 222, updatedAt: NOW });
  assert.equal(ctx.w.stats.sets[0].merge, true);
  assert.equal(ctx.w.stats.transactions, 0);
  assert.equal(ctx.doc().keyMode, "2");
  assert.equal(ctx.doc().failover, false);
  assert.deepEqual([r.answer.text, r.answer.alert], ["Saved", false]);
  assert.ok(r.edits[0].text.includes("Admin alerts: OFF"));
  assert.equal(alertsButton(shownMarkup(r)).callback_data, "st:a:1");
});

test("ABSOLUTE: pressing 'OFF' twice writes once and leaves alerts OFF; 'ON' twice likewise", async () => {
  const ctx = setup();
  assert.equal((await press(ctx, "st:a:0")).writes, 1);
  assert.equal(ctx.doc().alertsOn, false);
  const again = await press(ctx, "st:a:0");
  assert.equal(again.writes, 0, "nothing to change");
  assert.equal(again.answer.text, undefined);
  assert.equal(ctx.doc().alertsOn, false, "still OFF, not toggled back");
  assert.equal((await press(ctx, "st:a:0")).writes, 0);
  assert.equal(ctx.w.stats.sets.length, 1, "exactly one write in total");
  assert.equal((await press(ctx, "st:a:1")).writes, 1);
  assert.equal(ctx.doc().alertsOn, true);
  assert.equal((await press(ctx, "st:a:1")).writes, 0);
  assert.equal(ctx.doc().alertsOn, true);
});

test("a missing document: the first st:a:1 changes nothing (default is ON), the first st:a:0 creates the document", async () => {
  const ctx = setup();
  assert.equal((await press(ctx, "st:a:1")).writes, 0);
  assert.equal(ctx.doc(), undefined);
  assert.equal((await press(ctx, "st:a:0")).writes, 1);
  assert.deepEqual(ctx.doc(), { alertsOn: false, updatedBy: 111, updatedAt: NOW });
});

test("st:a presses never write marks, tiers, paused, lastTestAt or the alert timestamps", async () => {
  const ctx = setup({ data: { ...mark("1", HOUR), paused: true, tiers: { direct: false }, lastAlertAt: 5, lastCriticalAlertAt: 6, lastTestAt: 7 } });
  for (const d of ["st:a:0", "st:a:1", "st:a:0"]) await press(ctx, d);
  const allowed = new Set(["alertsOn", "updatedBy", "updatedAt"]);
  assert.equal(ctx.w.stats.sets.length, 3);
  for (const s of ctx.w.stats.sets) for (const k of Object.keys(s.data)) assert.ok(allowed.has(k), k);
  const d = ctx.doc();
  assert.equal(d.keys["1"].lastError, "403");
  assert.equal(d.paused, true);
  assert.deepEqual(d.tiers, { direct: false });
  assert.deepEqual([d.lastAlertAt, d.lastCriticalAlertAt, d.lastTestAt], [5, 6, 7]);
  assert.equal(ctx.w.stats.transactions, 0);
});

test("non-admin: st:a:0 and st:a:1 get an alert; nothing is read, written or edited", async () => {
  const ctx = setup({ data: { alertsOn: true } });
  for (const d of ["st:a:0", "st:a:1"]) {
    const r = await press(ctx, d, { from: 999 });
    assert.deepEqual([r.answer.text, r.answer.alert], ["Admins only.", true]);
    assert.equal(r.reads + r.writes + r.edits.length + r.sends.length, 0);
  }
  assert.equal(ctx.doc().alertsOn, true);
  const none = setup({ env: { SCRAPER_API_KEY: FAKE_KEY } });
  const r = await press(none, "st:a:0");
  assert.equal(r.answer.text, "No admins configured (ADMIN_USER_IDS is empty).");
  assert.equal(r.reads + r.writes, 0);
});

test("stale data next to the new one is still 'Menu outdated': st:a:2, st:a:on, st:a", async () => {
  const ctx = setup();
  for (const d of ["st:a:2", "st:a:on", "st:a"]) {
    const r = await press(ctx, d);
    assert.equal(r.answer.text, "Menu outdated, send /settings", d);
    assert.equal(r.reads + r.writes + r.edits.length, 0);
  }
});

test("st:a with a failing strict read: alert, nothing written; with a failing save: alert, no edit", async () => {
  const bad = setup({ readSettings: () => getSettingsStrict({ db: makeFakeDb({ error: new Error("UNAVAILABLE") }).db }) });
  const { result: r } = await captureConsole(() => press(bad, "st:a:0"));
  assert.deepEqual([r.answer.text, r.answer.alert, r.writes, r.edits.length], ["Couldn't read settings, try again", true, 0, 0]);
  const failing = setup({ dbOpts: { failSet: new Error("PERMISSION_DENIED") } });
  const { result: s } = await captureConsole(() => press(failing, "st:a:0"));
  assert.deepEqual([s.answer.text, s.answer.alert, s.edits.length], ["Couldn't save the setting, try again", true, 0]);
  assert.equal(failing.doc(), undefined);
});

test("st:a on an unchanged value hits 'message is not modified' quietly (no re-send, nothing logged)", async () => {
  const ctx = setup({ data: { alertsOn: false }, edit: () => ({ ok: false, description: "Bad Request: message is not modified" }) });
  const { result: r, logs } = await captureConsole(() => press(ctx, "st:a:0"));
  assert.equal(r.writes, 0);
  assert.equal(r.sends.length, 0);
  assert.equal(logs.length, 0);
});

test("st:a: any other edit failure re-sends the main menu as a new message", async () => {
  const ctx = setup({ edit: () => ({ ok: false, description: "Bad Request: message to edit not found" }) });
  const r = await press(ctx, "st:a:0");
  assert.equal(r.sends.length, 1);
  assert.equal(r.sends[0].text, r.edits[0].text);
  assert.ok(r.sends[0].text.includes("Admin alerts: OFF"));
});

// ---------------------------------------------------------------------------------------
// The toggle really changes what the key session does (real store, real session)
// ---------------------------------------------------------------------------------------

async function sessionOn(w, keys = ENV_TWO) {
  const sent = [];
  const session = await createKeySession({
    env: keys,
    now: () => NOW,
    readSettings: () => getSettings({ db: w.db }),
    store: createFirestoreStore(w.db),
    notify: async (id, text) => { sent.push(text); return { ok: true }; },
    adminIds: ["111"],
  });
  return { session, sent };
}

test("end to end: alerts OFF from the menu mutes the PER-KEY alert but the mark and the switch still happen", async () => {
  const ctx = setup();
  await press(ctx, "st:a:0");
  const { session, sent } = await sessionOn(ctx.w);
  assert.equal(session.alertsOn, false);
  const next = session.reportFailure(1, 403, { switches: 0 });
  await session.flush();
  assert.equal(next && next.id, 2, "failover still switched");
  assert.equal(ctx.doc().keys["1"].lastError, "403", "the mark is still written");
  assert.deepEqual(sent, [], "no per-key alert");
});

test("end to end: with alerts OFF the 'all keys exhausted' alert is STILL sent (critical alert never muted)", async () => {
  const ctx = setup();
  await press(ctx, "st:a:0");
  const { session, sent } = await sessionOn(ctx.w, ENV_ONE);
  session.reportFailure(1, 403, { switches: 0 }); // the only key fails: nothing left
  await session.flush();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].startsWith("🚨 All ScraperAPI keys are exhausted or invalid"));
  assert.ok(ctx.doc().lastCriticalAlertAt > 0);
  assert.equal(ctx.doc().alertsOn, false, "the session never touches the toggle");
});

test("end to end: alerts OFF and every key ALREADY marked at flow start: the critical alert is still sent (found by mutation testing)", async () => {
  const ctx = setup();
  await press(ctx, "st:a:0");
  ctx.w.db.collection("botSettings").doc("global").set({ keys: { "1": { exhaustedAt: NOW - HOUR, lastError: "403" }, "2": { exhaustedAt: NOW - HOUR, lastError: "401" } } }, { merge: true });
  const { session, sent } = await sessionOn(ctx.w);
  assert.equal(session.alertsOn, false);
  assert.equal(session.current(), null, "no usable key, so no ScraperAPI call");
  await session.flush();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].startsWith("🚨 All ScraperAPI keys are exhausted or invalid"));
});

test("end to end: alerts ON again sends the per-key alert", async () => {
  const ctx = setup();
  await press(ctx, "st:a:0");
  await press(ctx, "st:a:1");
  const { session, sent } = await sessionOn(ctx.w);
  session.reportFailure(1, 403, { switches: 0 });
  await session.flush();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].startsWith("⚠️ Key 1 …1111 exhausted"));
});

// ---------------------------------------------------------------------------------------
// Pinning a bad key with failover OFF: toast after saving
// ---------------------------------------------------------------------------------------

test("pinning an EXHAUSTED key with failover OFF: saved, then a toast warning; the submenu shows the warning", async () => {
  const ctx = setup({ data: { failover: false, ...mark("2", HOUR) } });
  const r = await press(ctx, "st:k:2");
  assert.equal(r.writes, 1);
  assert.equal(ctx.doc().keyMode, "2");
  assert.equal(r.answer.alert, false, "a toast, not a modal alert");
  assert.equal(r.answer.text, "Saved. ⚠️ Key 2 is exhausted and failover is OFF: all ScraperAPI calls will fail, the fallback tiers will be used.");
  assert.ok(r.answer.text.length <= 200);
  assert.ok(r.edits[0].text.includes("⚠️ Warning: Key 2 …2222 is pinned and exhausted (5h left), and failover is OFF."));
});

test("pinning an INVALID key with failover OFF: toast says invalid", async () => {
  const ctx = setup({ data: { failover: false, ...mark("1", HOUR, "401") } });
  const r = await press(ctx, "st:k:1");
  assert.equal(r.answer.text, "Saved. ⚠️ Key 1 is invalid and failover is OFF: all ScraperAPI calls will fail, the fallback tiers will be used.");
  assert.equal(r.answer.alert, false);
});

test("no warning toast when it does not apply: failover ON, key fine, mark expired, or Auto", async () => {
  const cases = [
    ["failover ON, key exhausted", { failover: true, ...mark("2", HOUR) }, "st:k:2"],
    ["failover OFF, key ok", { failover: false }, "st:k:2"],
    ["failover OFF, mark expired", { failover: false, ...mark("2", EXHAUSTED_TTL_MS + 1) }, "st:k:2"],
    ["failover OFF, Auto", { failover: false, ...mark("1", HOUR), keyMode: "2" }, "st:k:auto"],
    ["failover OFF, another key is bad", { failover: false, ...mark("1", HOUR) }, "st:k:2"],
  ];
  for (const [name, data, button] of cases) {
    const ctx = setup({ data });
    const r = await press(ctx, button);
    assert.equal(r.answer.text, "Saved", name);
    assert.equal(r.answer.alert, false, name);
  }
});

test("pressing the already-pinned bad key again writes nothing and gives no 'Saved' toast; the warning still shows", async () => {
  const ctx = setup({ data: { keyMode: "2", failover: false, ...mark("2", HOUR) } });
  const r = await press(ctx, "st:k:2");
  assert.equal(r.writes, 0);
  assert.equal(r.answer.text, undefined);
  assert.ok(r.edits[0].text.includes("⚠️ Warning"));
});

// CHANGED IN STEP 7 (menu cleanup 2): turning failover OFF while a pinned key is already bad now ALSO
// shows the warning toast (Step 6 only showed the warning in the menu). Turning it ON stays a plain "Saved".
test("turning failover OFF while a bad key is pinned: the main menu shows the warning and a toast; ON removes it", async () => {
  const ctx = setup({ data: { keyMode: "2", failover: true, ...mark("2", HOUR) } });
  const off = await press(ctx, "st:f:0");
  assert.equal(off.answer.text, "Saved. ⚠️ Key 2 is exhausted and failover is OFF: all ScraperAPI calls will fail, the fallback tiers will be used.");
  assert.equal(off.answer.alert, false, "a toast, not a modal alert");
  assert.ok(off.answer.text.length <= 200);
  assert.ok(off.edits[0].text.includes("⚠️ Warning: Key 2 …2222 is pinned and exhausted"));
  const on = await press(ctx, "st:f:1");
  assert.ok(!on.edits[0].text.includes("Warning"));
});

test("selecting a key that is not configured is still refused (no toast, no write)", async () => {
  const ctx = setup({ env: ENV_TWO, data: { failover: false } });
  const r = await press(ctx, "st:k:3");
  assert.deepEqual([r.answer.text, r.answer.alert, r.writes], ["Key 3 is not configured: set SCRAPER_API_KEY_3 in Vercel", true, 0]);
});

// ---------------------------------------------------------------------------------------
// Plain text, callback data, secrets
// ---------------------------------------------------------------------------------------

test("no parse_mode on any call, no full key anywhere, every callback_data under 64 bytes (alerts and warning paths)", async () => {
  const ctx = setup({ data: { failover: false, alertsOn: false, ...mark("2", HOUR), ...{ keyMode: "2" } } });
  const { logs } = await captureConsole(async () => {
    await menu.handleSettingsCommand({ chat: { id: 111, type: "private" }, from: { id: 111 } }, ctx.deps);
    for (const d of ["st:m", "st:ks", "st:a:1", "st:a:0", "st:k:2", "st:k:1", "st:f:0", "st:f:1", "st:a:0"]) await press(ctx, d);
  });
  const seen = JSON.stringify(ctx.calls) + logs.join("\n") + JSON.stringify(ctx.w.stats.sets) + JSON.stringify(ctx.doc());
  for (const k of ALL_FAKE_KEYS) assert.ok(!seen.includes(k), "full key leaked");
  for (const c of ctx.calls) assert.ok(!c.extra || !("parse_mode" in c.extra));
  const views = [
    menu.renderMain(settingsWith({ failover: false, alertsOn: false, keyMode: "2", ...mark("2", HOUR) }), ENV, NOW),
    menu.renderKeys(settingsWith({ failover: false, alertsOn: false, keyMode: "2", ...mark("2", HOUR, "401") }), ENV, NOW),
    menu.renderMain(settingsWith({ failover: false, keyMode: "3" }), ENV_TWO, NOW),
  ];
  for (const v of views) {
    for (const d of datas(v)) assert.ok(Buffer.byteLength(d, "utf8") <= 64);
    const text = v.text + labels(v).join("\n");
    for (const k of ALL_FAKE_KEYS) assert.ok(!text.includes(k));
    assert.ok(!/fakekey/i.test(text));
  }
});
