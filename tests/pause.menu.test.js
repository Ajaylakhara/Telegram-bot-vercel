"use strict";
// STEP 7: the Pause bot button (st:p:1 / st:p:0), the paused/pausedAt pair in the store, the
// banner, and the failover-OFF warning toast (menu cleanup 2). Fake keys only.

const test = require("node:test");
const assert = require("node:assert/strict");
const { FAKE_KEY, FAKE_KEY_2, FAKE_KEY_3, ALL_FAKE_KEYS, captureConsole } = require("./stubFetch");
const { makeWritableDb, makeFakeDb } = require("./fakeDb");
const { getSettingsStrict, createFirestoreStore, defaultSettings, normalizeSettings } = require("../routing/lib/settingsStore");
const { EXHAUSTED_TTL_MS } = require("../routing/lib/scraperKeys");
const menu = require("../routing/lib/settingsMenu");

const NOW = 1_800_000_000_000; // 2027-01-15T08:00:00.000Z
const HOUR = 3600000;
const PAUSED_AT = Date.UTC(2026, 11, 17, 14, 5, 9); // 2026-12-17 14:05:09 UTC
const ENV = { ADMIN_USER_IDS: "111,222", SCRAPER_API_KEY: FAKE_KEY, SCRAPER_API_KEY_2: FAKE_KEY_2, SCRAPER_API_KEY_3: FAKE_KEY_3 };
const ENV_TWO = { ADMIN_USER_IDS: "111", SCRAPER_API_KEY: FAKE_KEY, SCRAPER_API_KEY_2: FAKE_KEY_2 };

const settingsWith = (patch = {}) => ({ ...defaultSettings(), ...patch });
const mark = (id, ago, code = "403") => ({
  keys: { ...defaultSettings().keys, [id]: { exhaustedAt: NOW - ago, lastError: code, lastOkAt: null } },
});
const labels = (v) => v.reply_markup.inline_keyboard.flat().map((b) => b.text);
const datas = (v) => v.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
const pauseButton = (v) => v.reply_markup.inline_keyboard.flat().find((b) => b.text.startsWith("⏸️"));

// ---------- harness (a clock the test can move) ----------
function setup({ data, env = ENV, dbOpts = {}, readSettings, edit } = {}) {
  const w = makeWritableDb({ data, ...dbOpts });
  const clock = { t: NOW };
  const calls = [];
  const tg = {
    async answerCallbackQuery(id, text, alert) { calls.push({ m: "answer", id, text, alert }); },
    async editMessageText(chat, msgId, text, extra) { calls.push({ m: "edit", chat, msg: msgId, text, extra }); return edit ? edit() : { ok: true }; },
    async sendMessage(chat, text, extra) { calls.push({ m: "send", chat, text, extra }); return { ok: true }; },
  };
  const deps = {
    env,
    now: () => clock.t,
    readSettings: readSettings || (() => getSettingsStrict({ db: w.db, timeoutMs: 200 })),
    store: createFirestoreStore(w.db),
    tg,
  };
  return { w, calls, deps, clock, doc: w.doc };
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

// ---------------------------------------------------------------------------------------
// Store: the paused / pausedAt pair
// ---------------------------------------------------------------------------------------

test("saveSettings: ON writes {paused:true, pausedAt:now}, OFF writes {paused:false, pausedAt:null}, merge only, missing doc too", async () => {
  const w = makeWritableDb();
  const s = createFirestoreStore(w.db);
  await s.saveSettings({ paused: true, pausedAt: 5000 }, 111, 5000);
  assert.deepEqual(w.doc(), { paused: true, pausedAt: 5000, updatedBy: 111, updatedAt: 5000 });
  await s.saveSettings({ paused: false, pausedAt: null }, 222, 9000);
  assert.deepEqual(w.doc(), { paused: false, pausedAt: null, updatedBy: 222, updatedAt: 9000 });
  assert.ok(w.stats.sets.every((x) => x.merge === true));
  assert.equal(w.stats.transactions, 0);
});

test("saveSettings: pausedAt is accepted ONLY together with paused, and only in the two valid shapes", async () => {
  const w = makeWritableDb();
  const s = createFirestoreStore(w.db);
  const bad = [
    { pausedAt: 5000 }, { pausedAt: null },                       // pausedAt alone
    { paused: true }, { paused: false },                          // paused alone
    { paused: true, pausedAt: null },                             // ON without a time
    { paused: false, pausedAt: 5000 },                            // OFF but a stale time
    { paused: true, pausedAt: 0 }, { paused: true, pausedAt: -1 }, { paused: true, pausedAt: NaN },
    { paused: true, pausedAt: Infinity }, { paused: true, pausedAt: "5000" }, { paused: true, pausedAt: undefined },
    { paused: true, pausedAt: new Date(5) }, { paused: "yes", pausedAt: 5 }, { paused: 1, pausedAt: 5 }, { paused: null, pausedAt: null },
    { alertsOn: false, pausedAt: 5000 },                          // pausedAt next to an unrelated field
    { keyMode: "2", paused: true },                               // pair broken by another field
  ];
  for (const patch of bad) await assert.rejects(() => s.saveSettings(patch, 1, 1), Error, JSON.stringify(patch));
  assert.equal(w.stats.writes, 0, "a refused patch writes nothing");
  assert.equal(w.doc(), undefined);
});

test("saveSettings: the whitelist is still strict for everything else (tiers, keys, lastTestAt, alert timestamps)", async () => {
  const w = makeWritableDb();
  const s = createFirestoreStore(w.db);
  for (const patch of [
    { tiers: { direct: false } }, { keys: {} }, { lastTestAt: 1 }, { lastAlertAt: 1 }, { lastCriticalAlertAt: 1 },
    { paused: true, pausedAt: 5, tiers: { direct: false } }, { paused: true, pausedAt: 5, keys: {} }, { paused: true, pausedAt: 5, lastTestAt: 1 },
    { updatedAt: 1 }, { updatedBy: 1 },
  ]) await assert.rejects(() => s.saveSettings(patch, 1, 1), Error, JSON.stringify(patch));
  assert.equal(w.stats.writes, 0);
});

test("saveSettings with the pause pair leaves marks, tiers, alerts and timestamps alone", async () => {
  const w = makeWritableDb({ data: { keys: { "1": { exhaustedAt: 1, lastError: "403" } }, tiers: { direct: false }, alertsOn: false, lastAlertAt: 9, lastTestAt: 7, keyMode: "2" } });
  await createFirestoreStore(w.db).saveSettings({ paused: true, pausedAt: 77 }, 1, 78);
  const d = w.doc();
  assert.deepEqual(d.keys["1"], { exhaustedAt: 1, lastError: "403" });
  assert.deepEqual(d.tiers, { direct: false });
  assert.deepEqual([d.alertsOn, d.lastAlertAt, d.lastTestAt, d.keyMode], [false, 9, 7, "2"]);
  assert.deepEqual([d.paused, d.pausedAt], [true, 77]);
});

test("normalizeSettings keeps pausedAt (number, Date, Timestamp-like); a missing, null or junk pausedAt becomes null", () => {
  assert.equal(normalizeSettings({ paused: true, pausedAt: PAUSED_AT }).pausedAt, PAUSED_AT);
  assert.equal(normalizeSettings({ paused: true, pausedAt: new Date(PAUSED_AT) }).pausedAt, PAUSED_AT);
  assert.equal(normalizeSettings({ paused: true, pausedAt: { toMillis: () => PAUSED_AT } }).pausedAt, PAUSED_AT);
  for (const junk of [undefined, null, "", "yesterday", -5, 0, NaN, {}, [], true]) {
    const s = normalizeSettings({ paused: true, pausedAt: junk });
    assert.equal(s.pausedAt, null, String(junk));
    assert.equal(s.paused, true, "paused itself is not affected");
  }
  assert.equal(normalizeSettings({ paused: true }).pausedAt, null, "a document that never had pausedAt");
  assert.equal(normalizeSettings(undefined).pausedAt, null);
  assert.equal(normalizeSettings({}).paused, false);
  assert.equal(defaultSettings().pausedAt, null);
});

test("a document written by the store round-trips through the strict read", async () => {
  const w = makeWritableDb();
  await createFirestoreStore(w.db).saveSettings({ paused: true, pausedAt: PAUSED_AT }, 111, PAUSED_AT);
  const s = await getSettingsStrict({ db: w.db });
  assert.deepEqual([s.paused, s.pausedAt], [true, PAUSED_AT]);
});

// ---------------------------------------------------------------------------------------
// Callback data and rendering
// ---------------------------------------------------------------------------------------

test("parseCallback: st:p:1 and st:p:0 are absolute; everything else is unknown", () => {
  assert.deepEqual(menu.parseCallback("st:p:1"), { action: "pause", value: true });
  assert.deepEqual(menu.parseCallback("st:p:0"), { action: "pause", value: false });
  for (const bad of ["st:p", "st:p:", "st:p:2", "st:p:on", "st:p:true", "st:P:1", "st:p:1 ", " st:p:1", "st:p:1:0", "st:pa:1", "st:p:1\n", "st:pause"]) {
    assert.equal(menu.parseCallback(bad), null, JSON.stringify(bad));
  }
});

test("banner: the FIRST line of the main menu, only while paused, with the UTC time", () => {
  const v = menu.renderMain(settingsWith({ paused: true, pausedAt: PAUSED_AT }), ENV, NOW);
  const lines = v.text.split("\n");
  assert.equal(lines[0], "⏸️ BOT IS PAUSED since 2026-12-17 14:05:09 (UTC)");
  assert.equal(lines[1], "");
  assert.equal(lines[2], "⚙️ Settings");
  assert.equal((v.text.match(/BOT IS PAUSED/g) || []).length, 1);
});

test("banner: paused without a known time still shows (hand-edited document)", () => {
  for (const pausedAt of [null, undefined, "x", 0]) {
    const v = menu.renderMain(settingsWith({ paused: true, pausedAt }), ENV, NOW);
    assert.equal(v.text.split("\n")[0], "⏸️ BOT IS PAUSED (since time unknown)");
  }
});

test("banner: NEVER when not paused, even if a stale pausedAt is in the document", () => {
  for (const s of [settingsWith(), settingsWith({ pausedAt: PAUSED_AT }), settingsWith({ paused: false, pausedAt: PAUSED_AT }), settingsWith({ paused: "true" })]) {
    const v = menu.renderMain(s, ENV, NOW);
    assert.ok(!v.text.includes("PAUSED"), v.text.split("\n")[0]);
    assert.equal(v.text.split("\n")[0], "⚙️ Settings");
  }
});

test("the key submenu has no banner and is unchanged while paused", () => {
  const a = menu.renderKeys(settingsWith(), ENV, NOW);
  const b = menu.renderKeys(settingsWith({ paused: true, pausedAt: PAUSED_AT }), ENV, NOW);
  assert.deepEqual(a, b);
});

test("Pause row: '⏸️ Pause bot: ON/OFF', absolute targets (OFF shows st:p:1, ON shows st:p:0), body lines", () => {
  const off = menu.renderMain(settingsWith(), ENV, NOW);
  assert.deepEqual([pauseButton(off).text, pauseButton(off).callback_data], ["⏸️ Pause bot: OFF", "st:p:1"]);
  assert.ok(off.text.includes("Pause bot: OFF"));
  assert.ok(off.text.includes("Pausing stops all new scraping for everyone, including admins. Jobs already running finish."));
  assert.ok(off.text.includes("Tap the pause button to turn it ON."));
  const on = menu.renderMain(settingsWith({ paused: true, pausedAt: PAUSED_AT }), ENV, NOW);
  assert.deepEqual([pauseButton(on).text, pauseButton(on).callback_data], ["⏸️ Pause bot: ON", "st:p:0"]);
  assert.ok(on.text.includes("Tap the pause button to turn it OFF."));
});

// CHANGED IN STEP 8: the Test scraper row (st:test) sits between pause and close.
test("main menu row order is key, failover, alerts, pause, test, close; every button text is at most 64 characters", () => {
  for (const s of [settingsWith(), settingsWith({ paused: true, pausedAt: PAUSED_AT, alertsOn: false, failover: false, keyMode: "2", ...mark("2", HOUR) })]) {
    const v = menu.renderMain(s, ENV, NOW);
    assert.deepEqual(datas(v).map((d) => d.split(":").slice(0, 2).join(":")), ["st:ks", "st:f", "st:a", "st:p", "st:test", "st:x"]);
    for (const b of v.reply_markup.inline_keyboard.flat()) {
      assert.ok(b.text.length <= 64, `${b.text.length}: ${b.text}`);
      assert.ok(Buffer.byteLength(b.callback_data, "utf8") <= 64);
      assert.notEqual(menu.parseCallback(b.callback_data), null);
    }
  }
});

test("menu cleanup 1: the alerts button is short ('🔔 Admin alerts: ON/OFF'); the full explanation stays in the body", () => {
  for (const alertsOn of [true, false]) {
    const v = menu.renderMain(settingsWith({ alertsOn }), ENV, NOW);
    assert.ok(labels(v).includes(`🔔 Admin alerts: ${alertsOn ? "ON" : "OFF"}`));
    assert.ok(v.text.includes('OFF mutes per-key alerts only. The "all keys exhausted" alert is always sent.'));
  }
});

// CHANGED IN STEP 8: the TEXT is unchanged; only the keyboard gains the "🧪 Test scraper" row.
test("GOLDEN: the not-paused main menu text is exactly Step 6 plus the pause lines", () => {
  const v = menu.renderMain(settingsWith(), ENV, NOW);
  assert.equal(
    v.text,
    [
      "⚙️ Settings",
      "",
      "Scraper key: Auto (now Key 1)",
      "Auto-failover: ON",
      "Failover only matters when a key is pinned (Auto always fails over).",
      "Admin alerts: ON",
      'OFF mutes per-key alerts only. The "all keys exhausted" alert is always sent.',
      "Pause bot: OFF",
      "Pausing stops all new scraping for everyone, including admins. Jobs already running finish.",
      "",
      "Tap the failover button to turn it OFF.",
      "Tap the alerts button to turn it OFF.",
      "Tap the pause button to turn it ON.",
    ].join("\n")
  );
  assert.deepEqual(labels(v), ["🔑 Scraper key: Auto (now Key 1)", "🔁 Auto-failover: ON (only when a key is pinned)", "🔔 Admin alerts: ON", "⏸️ Pause bot: OFF", "🧪 Test scraper", "❌ Close"]);
});

// ---------------------------------------------------------------------------------------
// Pressing st:p:1 / st:p:0
// ---------------------------------------------------------------------------------------

test("st:p:1: writes {paused:true, pausedAt:now} + updatedBy/updatedAt (merge), toast, main menu with the banner and a resume button", async () => {
  const ctx = setup({ data: { keyMode: "2" } });
  const r = await press(ctx, "st:p:1", { from: 222 });
  assert.deepEqual([r.reads, r.writes], [1, 1]);
  assert.deepEqual(ctx.w.stats.sets[0].data, { paused: true, pausedAt: NOW, updatedBy: 222, updatedAt: NOW });
  assert.equal(ctx.w.stats.sets[0].merge, true);
  assert.equal(ctx.w.stats.transactions, 0);
  assert.equal(ctx.doc().keyMode, "2", "other fields untouched");
  assert.deepEqual([r.answer.text, r.answer.alert], ["Bot paused. Press again to resume", false]);
  assert.ok(r.edits[0].text.startsWith("⏸️ BOT IS PAUSED since 2027-01-15 08:00:00 (UTC)\n\n⚙️ Settings"));
  assert.equal(pauseButton({ reply_markup: r.edits[0].extra.reply_markup }).callback_data, "st:p:0");
});

test("st:p:0: writes {paused:false, pausedAt:null}, toast 'Bot resumed.', banner gone", async () => {
  const ctx = setup({ data: { paused: true, pausedAt: PAUSED_AT } });
  const r = await press(ctx, "st:p:0");
  assert.deepEqual([r.reads, r.writes], [1, 1]);
  assert.deepEqual(ctx.w.stats.sets[0].data, { paused: false, pausedAt: null, updatedBy: 111, updatedAt: NOW });
  assert.deepEqual(ctx.doc(), { paused: false, pausedAt: null, updatedBy: 111, updatedAt: NOW });
  assert.deepEqual([r.answer.text, r.answer.alert], ["Bot resumed.", false]);
  assert.ok(!r.edits[0].text.includes("PAUSED"));
});

test("pressing ON when already ON writes NOTHING and does NOT overwrite pausedAt (even much later)", async () => {
  const ctx = setup();
  await press(ctx, "st:p:1");
  assert.equal(ctx.doc().pausedAt, NOW);
  ctx.clock.t = NOW + 5 * HOUR;
  const again = await press(ctx, "st:p:1");
  assert.equal(again.writes, 0);
  assert.equal(again.answer.text, undefined, "no 'paused' toast for a press that changed nothing");
  assert.equal(ctx.doc().pausedAt, NOW, "the original pause time is kept");
  assert.equal(ctx.doc().updatedAt, NOW);
  assert.ok(again.edits[0].text.includes("since 2027-01-15 08:00:00 (UTC)"));
  assert.equal(ctx.w.stats.sets.length, 1, "exactly one write in total");
});

test("pressing OFF twice writes once; ON again after OFF stamps a NEW pausedAt", async () => {
  const ctx = setup({ data: { paused: true, pausedAt: PAUSED_AT } });
  assert.equal((await press(ctx, "st:p:0")).writes, 1);
  assert.equal((await press(ctx, "st:p:0")).writes, 0);
  assert.deepEqual([ctx.doc().paused, ctx.doc().pausedAt], [false, null]);
  ctx.clock.t = NOW + HOUR;
  assert.equal((await press(ctx, "st:p:1")).writes, 1);
  assert.deepEqual([ctx.doc().paused, ctx.doc().pausedAt], [true, NOW + HOUR]);
});

test("first ever press on a MISSING document: OFF changes nothing, ON creates the document", async () => {
  const ctx = setup();
  assert.equal((await press(ctx, "st:p:0")).writes, 0);
  assert.equal(ctx.doc(), undefined);
  assert.equal((await press(ctx, "st:p:1")).writes, 1);
  assert.deepEqual(ctx.doc(), { paused: true, pausedAt: NOW, updatedBy: 111, updatedAt: NOW });
});

test("a document with paused:true but NO pausedAt (hand edit): ON writes nothing, OFF writes the clean pair; the banner says the time is unknown", async () => {
  const ctx = setup({ data: { paused: true } });
  const view = await press(ctx, "st:m");
  assert.ok(view.edits[0].text.startsWith("⏸️ BOT IS PAUSED (since time unknown)"));
  assert.equal((await press(ctx, "st:p:1")).writes, 0);
  assert.equal((await press(ctx, "st:p:0")).writes, 1);
  assert.deepEqual([ctx.doc().paused, ctx.doc().pausedAt], [false, null]);
});

test("pause presses write ONLY paused, pausedAt, updatedBy, updatedAt: never marks, tiers, alerts, key settings", async () => {
  const ctx = setup({ data: { ...mark("1", HOUR), tiers: { direct: false }, alertsOn: false, keyMode: "3", failover: false, lastAlertAt: 5, lastTestAt: 7 } });
  for (const d of ["st:p:1", "st:p:0", "st:p:1", "st:p:0"]) await press(ctx, d);
  const allowed = new Set(["paused", "pausedAt", "updatedBy", "updatedAt"]);
  assert.equal(ctx.w.stats.sets.length, 4);
  for (const s of ctx.w.stats.sets) for (const k of Object.keys(s.data)) assert.ok(allowed.has(k), k);
  const d = ctx.doc();
  assert.equal(d.keys["1"].lastError, "403");
  assert.deepEqual(d.tiers, { direct: false });
  assert.deepEqual([d.alertsOn, d.keyMode, d.failover, d.lastAlertAt, d.lastTestAt], [false, "3", false, 5, 7]);
  assert.equal(ctx.w.stats.transactions, 0);
});

test("a non-admin cannot pause or resume: alert, nothing read, written or edited", async () => {
  const ctx = setup({ data: { paused: true, pausedAt: PAUSED_AT } });
  for (const d of ["st:p:1", "st:p:0"]) {
    const r = await press(ctx, d, { from: 999 });
    assert.deepEqual([r.answer.text, r.answer.alert], ["Admins only.", true]);
    assert.equal(r.reads + r.writes + r.edits.length + r.sends.length, 0);
  }
  assert.deepEqual([ctx.doc().paused, ctx.doc().pausedAt], [true, PAUSED_AT]);
  const none = setup({ env: { SCRAPER_API_KEY: FAKE_KEY } });
  const r = await press(none, "st:p:1");
  assert.equal(r.answer.text, "No admins configured (ADMIN_USER_IDS is empty).");
  assert.equal(none.doc(), undefined);
});

test("stale or unknown pause data is 'Menu outdated, send /settings'", async () => {
  const ctx = setup();
  for (const d of ["st:p:2", "st:p:on", "st:p", "st:pause", "st:p:1:1"]) {
    const r = await press(ctx, d);
    assert.equal(r.answer.text, "Menu outdated, send /settings", d);
    assert.equal(r.reads + r.writes + r.edits.length, 0);
  }
});

test("pause with a failing strict read: alert and NOTHING written; with a failing save: alert, no edit", async () => {
  const bad = setup({ readSettings: () => getSettingsStrict({ db: makeFakeDb({ error: new Error("UNAVAILABLE") }).db }) });
  const { result: r } = await captureConsole(() => press(bad, "st:p:1"));
  assert.deepEqual([r.answer.text, r.answer.alert, r.writes, r.edits.length], ["Couldn't read settings, try again", true, 0, 0]);
  const failing = setup({ dbOpts: { failSet: new Error("PERMISSION_DENIED") } });
  const { result: s } = await captureConsole(() => press(failing, "st:p:1"));
  assert.deepEqual([s.answer.text, s.answer.alert, s.edits.length], ["Couldn't save the setting, try again", true, 0]);
  assert.equal(failing.doc(), undefined);
});

test("'message is not modified' on a pause press is quiet; another edit failure re-sends the main menu", async () => {
  const quiet = setup({ data: { paused: true, pausedAt: PAUSED_AT }, edit: () => ({ ok: false, description: "Bad Request: message is not modified" }) });
  const { result: r, logs } = await captureConsole(() => press(quiet, "st:p:1"));
  assert.equal(r.sends.length, 0);
  assert.equal(logs.length, 0);
  const resend = setup({ edit: () => ({ ok: false, description: "Bad Request: message to edit not found" }) });
  const s = await press(resend, "st:p:1");
  assert.equal(s.sends.length, 1);
  assert.ok(s.sends[0].text.startsWith("⏸️ BOT IS PAUSED"));
});

test("pause toast is a toast (not a modal), under 200 characters, plain text, and no key appears anywhere", async () => {
  const ctx = setup({ data: { ...mark("2", HOUR), keyMode: "2", failover: false } });
  const { logs } = await captureConsole(async () => {
    for (const d of ["st:p:1", "st:p:0", "st:p:1", "st:m", "st:ks"]) await press(ctx, d);
    await menu.handleSettingsCommand({ chat: { id: 111, type: "private" }, from: { id: 111 } }, ctx.deps);
  });
  const seen = JSON.stringify(ctx.calls) + logs.join("\n") + JSON.stringify(ctx.w.stats.sets);
  for (const k of ALL_FAKE_KEYS) assert.ok(!seen.includes(k));
  for (const c of ctx.calls) assert.ok(!c.extra || !("parse_mode" in c.extra));
  for (const c of ctx.calls.filter((x) => x.m === "answer")) assert.ok(!c.text || c.text.length <= 200);
});

// ---------------------------------------------------------------------------------------
// Menu cleanup 2: failover OFF while a pinned key is already bad -> warning toast
// ---------------------------------------------------------------------------------------

test("cleanup 2: failover OFF with a pinned EXHAUSTED key shows the warning toast (not modal, under 200 chars)", async () => {
  const ctx = setup({ data: { keyMode: "2", failover: true, ...mark("2", HOUR) } });
  const r = await press(ctx, "st:f:0");
  assert.equal(r.writes, 1);
  assert.equal(r.answer.text, "Saved. ⚠️ Key 2 is exhausted and failover is OFF: all ScraperAPI calls will fail, the fallback tiers will be used.");
  assert.equal(r.answer.alert, false);
  assert.ok(r.answer.text.length <= 200);
  assert.ok(r.edits[0].text.includes("⚠️ Warning: Key 2 …2222 is pinned and exhausted (5h left)"));
});

test("cleanup 2: pinned INVALID key and pinned NOT CONFIGURED key give their own toast", async () => {
  const inv = setup({ data: { keyMode: "1", failover: true, ...mark("1", HOUR, "401") } });
  assert.equal((await press(inv, "st:f:0")).answer.text, "Saved. ⚠️ Key 1 is invalid and failover is OFF: all ScraperAPI calls will fail, the fallback tiers will be used.");
  const nc = setup({ env: ENV_TWO, data: { keyMode: "3", failover: true } }); // hand-edited keyMode, slot 3 missing
  const r = await press(nc, "st:f:0");
  assert.equal(r.answer.text, "Saved. ⚠️ Key 3 is not configured and failover is OFF: no ScraperAPI call will be made, the fallback tiers will be used.");
  assert.equal(r.answer.alert, false);
});

test("cleanup 2: no warning toast when it does not apply (plain 'Saved')", async () => {
  const cases = [
    ["failover ON", { keyMode: "2", failover: false, ...mark("2", HOUR) }, "st:f:1"],
    ["pinned key ok", { keyMode: "2", failover: true }, "st:f:0"],
    ["Auto, even with marks", { keyMode: "auto", failover: true, ...mark("1", HOUR) }, "st:f:0"],
    ["mark expired", { keyMode: "2", failover: true, ...mark("2", EXHAUSTED_TTL_MS + 1) }, "st:f:0"],
    ["another key is bad, pinned is fine", { keyMode: "2", failover: true, ...mark("1", HOUR) }, "st:f:0"],
  ];
  for (const [name, data, button] of cases) {
    const r = await press(setup({ data }), button);
    assert.deepEqual([r.answer.text, r.answer.alert], ["Saved", false], name);
  }
});

test("cleanup 2: pressing OFF when failover is already OFF writes nothing and gives no toast; the menu still warns", async () => {
  const ctx = setup({ data: { keyMode: "2", failover: false, ...mark("2", HOUR) } });
  const r = await press(ctx, "st:f:0");
  assert.equal(r.writes, 0);
  assert.equal(r.answer.text, undefined);
  assert.ok(r.edits[0].text.includes("⚠️ Warning"));
});

test("cleanup 2 does not change the pin toast from Step 6", async () => {
  const ctx = setup({ data: { failover: false, ...mark("2", HOUR) } });
  const r = await press(ctx, "st:k:2");
  assert.equal(r.answer.text, "Saved. ⚠️ Key 2 is exhausted and failover is OFF: all ScraperAPI calls will fail, the fallback tiers will be used.");
});
