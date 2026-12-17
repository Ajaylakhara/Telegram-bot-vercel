"use strict";
// STEP 5: the /settings menu. Rendering, the command, and every button, with a fake Telegram
// and a fake Firestore. Nothing here loads firebase.js, telegram.js or the real .env.

const test = require("node:test");
const assert = require("node:assert/strict");
const { FAKE_KEY, FAKE_KEY_2, FAKE_KEY_3, ALL_FAKE_KEYS, captureConsole, scrub } = require("./stubFetch");
const { makeWritableDb, makeFakeDb } = require("./fakeDb");
const { getSettingsStrict, createFirestoreStore, defaultSettings } = require("../routing/lib/settingsStore");
const { EXHAUSTED_TTL_MS } = require("../routing/lib/scraperKeys");
const menu = require("../routing/lib/settingsMenu");

const NOW = 1_800_000_000_000;
const HOUR = 3600000;
const ENV = {
  ADMIN_USER_IDS: "111,222",
  SCRAPER_API_KEY: FAKE_KEY, // tail …1111
  SCRAPER_API_KEY_2: FAKE_KEY_2, // tail …2222
  SCRAPER_API_KEY_3: FAKE_KEY_3, // tail …3333
};
const ENV_ONE_KEY = { ADMIN_USER_IDS: "111", SCRAPER_API_KEY: FAKE_KEY };

const settingsWith = (patch = {}) => ({ ...defaultSettings(), ...patch });
const marked = (id, ago, code = "403") => ({
  keys: { ...defaultSettings().keys, [id]: { exhaustedAt: NOW - ago, lastError: code, lastOkAt: null } },
});
const labels = (view) => view.reply_markup.inline_keyboard.flat().map((b) => b.text);
const datas = (view) => view.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);

// ---------------------------------------------------------------------------------------
// Harness: fake Telegram (records every call) + writable fake Firestore + real store/reader
// ---------------------------------------------------------------------------------------

function setup({ data, env = ENV, dbOpts = {}, edit, readSettings } = {}) {
  const w = makeWritableDb({ data, ...dbOpts });
  const calls = [];
  const tg = {
    async answerCallbackQuery(id, text, alert) { calls.push({ m: "answer", id, text, alert }); },
    async editMessageText(chat, msg, text, extra) {
      calls.push({ m: "edit", chat, msg, text, extra });
      return edit ? edit(calls.filter((c) => c.m === "edit").length) : { ok: true };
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
  message: o.noMessage ? undefined : { chat: { id: o.chat === undefined ? 111 : o.chat }, message_id: o.msg || 77 },
});

/** Presses a button. Asserts Telegram's rule: exactly ONE answer per press. */
async function press(ctx, data, o) {
  ctx.calls.length = 0;
  ctx.w.stats.reads = 0;
  ctx.w.stats.writes = 0;
  await menu.handleSettingsCallback(cq(data, o), ctx.deps);
  const answers = ctx.calls.filter((c) => c.m === "answer");
  assert.equal(answers.length, 1, `callback must be answered exactly once (got ${answers.length}) for ${data}`);
  return {
    answer: answers[0],
    edits: ctx.calls.filter((c) => c.m === "edit"),
    sends: ctx.calls.filter((c) => c.m === "send"),
    reads: ctx.w.stats.reads,
    writes: ctx.w.stats.writes,
  };
}

async function command(ctx, message) {
  ctx.calls.length = 0;
  ctx.w.stats.reads = 0;
  ctx.w.stats.writes = 0;
  await menu.handleSettingsCommand(message, ctx.deps);
  return { sends: ctx.calls.filter((c) => c.m === "send"), reads: ctx.w.stats.reads, writes: ctx.w.stats.writes };
}

const msg = (o = {}) => ({
  chat: { id: o.chat === undefined ? 111 : o.chat, type: o.type || "private" },
  from: o.noFrom ? undefined : { id: o.from === undefined ? 111 : o.from },
  text: "/settings",
});

// ---------------------------------------------------------------------------------------
// Command and callback data
// ---------------------------------------------------------------------------------------

test("isSettingsCommand: /settings and /settings@bot, not other words", () => {
  for (const t of ["/settings", " /settings ", "/SETTINGS", "/settings@MyBot", "/settings@my_bot_1", "/settings now"]) {
    assert.equal(menu.isSettingsCommand(t), true, t);
  }
  for (const t of ["/settingsx", "settings", "/setting", "hello /settings", "/settings@", "/start", "", null, undefined, 5]) {
    assert.equal(menu.isSettingsCommand(t), false, String(t));
  }
});

test("parseCallback: only the exact absolute actions are known", () => {
  assert.deepEqual(menu.parseCallback("st:m"), { action: "main" });
  assert.deepEqual(menu.parseCallback("st:ks"), { action: "keys" });
  assert.deepEqual(menu.parseCallback("st:x"), { action: "close" });
  for (const v of ["auto", "1", "2", "3"]) assert.deepEqual(menu.parseCallback(`st:k:${v}`), { action: "key", value: v });
  assert.deepEqual(menu.parseCallback("st:f:1"), { action: "failover", value: true });
  assert.deepEqual(menu.parseCallback("st:f:0"), { action: "failover", value: false });
  for (const bad of ["st:", "st:k:4", "st:k:0", "st:k:AUTO", "st:k:", "st:f:2", "st:f:on", "st:f", "st:m ", " st:m", "st:x:1", "st:t", "st:ks:1", "mail", "", null, undefined, 7, "st:k:1\n"]) {
    assert.equal(menu.parseCallback(bad), null, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------

// CHANGED IN STEP 6: the main menu has a fourth row (Admin alerts), so the button list and the
// callback list grow by one. Everything else in these assertions is as in Step 5.
// CHANGED IN STEP 7: a fifth row (Pause bot) and the shorter alerts button ("🔔 Admin alerts: ON").
// CHANGED IN STEP 8: a sixth row, "🧪 Test scraper" (st:test), between Pause and Close.
test("main menu, all keys ok: 'Scraper key: Auto (now Key 1)', failover ON, alerts ON, pause OFF, test, six buttons", () => {
  const v = menu.renderMain(settingsWith(), ENV, NOW);
  assert.ok(v.text.includes("Scraper key: Auto (now Key 1)"));
  assert.ok(v.text.includes("Auto-failover: ON"));
  assert.deepEqual(labels(v), [
    "🔑 Scraper key: Auto (now Key 1)",
    "🔁 Auto-failover: ON (only when a key is pinned)",
    "🔔 Admin alerts: ON",
    "⏸️ Pause bot: OFF",
    "🧪 Test scraper",
    "❌ Close",
  ]);
  assert.deepEqual(datas(v), ["st:ks", "st:f:0", "st:a:0", "st:p:1", "st:test", "st:x"]); // CHANGED IN STEP 7: + st:p:1; CHANGED IN STEP 8: + st:test
});

test("failover button: absolute target (ON shows st:f:0, OFF shows st:f:1) and always says it matters only when pinned", () => {
  const on = menu.renderMain(settingsWith({ failover: true }), ENV, NOW);
  const off = menu.renderMain(settingsWith({ failover: false }), ENV, NOW);
  // CHANGED IN STEP 7: + st:p:1 (the Pause bot row)
  // CHANGED IN STEP 8: + st:test (the Test scraper row)
  assert.deepEqual(datas(on), ["st:ks", "st:f:0", "st:a:0", "st:p:1", "st:test", "st:x"]);
  assert.deepEqual(datas(off), ["st:ks", "st:f:1", "st:a:0", "st:p:1", "st:test", "st:x"]);
  for (const v of [on, off]) {
    assert.ok(labels(v)[1].includes("only when a key is pinned"), labels(v)[1]);
    assert.ok(v.text.includes("Auto always fails over"), "body explains that Auto always fails over");
  }
  assert.ok(off.text.includes("Auto-failover: OFF"));
});

test("main menu 'now' wording: pinned, pinned but moved, nothing usable, nothing configured", () => {
  const line = (s, env = ENV) => menu.renderMain(s, env, NOW).text.split("\n").find((l) => l.startsWith("Scraper key:"));
  assert.equal(line(settingsWith({ keyMode: "2" })), "Scraper key: Key 2");
  assert.equal(line(settingsWith({ keyMode: "2", ...marked("2", HOUR) })), "Scraper key: Key 2 (now Key 1)");
  assert.equal(line(settingsWith({ keyMode: "2", failover: false, ...marked("2", HOUR) })), "Scraper key: Key 2");
  assert.equal(line(settingsWith({ keyMode: "3" }), ENV_ONE_KEY), "Scraper key: Key 3 (now Key 1)");
  assert.equal(line(settingsWith({ keyMode: "3", failover: false }), ENV_ONE_KEY), "Scraper key: Key 3 (now none, using fallback tiers)");
  assert.equal(line(settingsWith(marked("1", HOUR)), ENV_ONE_KEY), "Scraper key: Auto (now none, using fallback tiers)");
  assert.equal(line(settingsWith(), { ADMIN_USER_IDS: "111" }), "Scraper key: Auto (now none, no key configured)");
  assert.equal(line(settingsWith(marked("1", HOUR))), "Scraper key: Auto (now Key 2)");
});

test("key submenu, scenario 1: all keys ok, Auto selected", () => {
  const v = menu.renderKeys(settingsWith(), ENV, NOW);
  assert.deepEqual(labels(v), ["✓ Auto", "1 …1111 ok", "2 …2222 ok", "3 …3333 ok", "⬅️ Back"]);
  assert.deepEqual(datas(v), ["st:k:auto", "st:k:1", "st:k:2", "st:k:3", "st:m"]);
});

test("key submenu, scenario 2: Key 1 exhausted (hours left), Key 2 invalid, Key 3 ok", () => {
  const s = settingsWith({
    keyMode: "1",
    keys: {
      "1": { exhaustedAt: NOW - HOUR, lastError: "403", lastOkAt: null },
      "2": { exhaustedAt: NOW - 2 * HOUR, lastError: "401", lastOkAt: null },
      "3": { exhaustedAt: null, lastError: null, lastOkAt: null },
    },
  });
  const v = menu.renderKeys(s, ENV, NOW);
  assert.deepEqual(labels(v), ["Auto", "✓ 1 …1111 exhausted (5h left)", "2 …2222 invalid, check env var", "3 …3333 ok", "⬅️ Back"]);
});

test("key submenu, scenario 3: only Key 1 configured", () => {
  const v = menu.renderKeys(settingsWith(), ENV_ONE_KEY, NOW);
  assert.deepEqual(labels(v), ["✓ Auto", "1 …1111 ok", "2 not configured", "3 not configured", "⬅️ Back"]);
});

test("key submenu: the check mark follows keyMode (including a pinned key that is not configured)", () => {
  for (const [mode, idx] of [["auto", 0], ["1", 1], ["2", 2], ["3", 3]]) {
    const l = labels(menu.renderKeys(settingsWith({ keyMode: mode }), ENV_ONE_KEY, NOW));
    l.forEach((t, i) => assert.equal(t.startsWith("✓ "), i === idx, `${mode}: ${t}`));
  }
});

test("slot status: time left rounds up, expires exactly at 6 h, an expired mark shows ok, lastError tells exhausted from invalid", () => {
  const st = (s) => menu.slotStatus(1, [{ id: 1, key: FAKE_KEY }], s, NOW).text;
  assert.equal(st(settingsWith(marked("1", 1))), "exhausted (6h left)");
  assert.equal(st(settingsWith(marked("1", EXHAUSTED_TTL_MS - 30 * 60000))), "exhausted (1h left)");
  assert.equal(st(settingsWith(marked("1", EXHAUSTED_TTL_MS - 1))), "exhausted (1h left)");
  assert.equal(st(settingsWith(marked("1", EXHAUSTED_TTL_MS))), "ok");
  assert.equal(st(settingsWith(marked("1", EXHAUSTED_TTL_MS + HOUR))), "ok");
  assert.equal(st(settingsWith(marked("1", HOUR, "401"))), "invalid, check env var");
  assert.equal(st(settingsWith(marked("1", HOUR, "weird"))), "exhausted (5h left)");
  assert.equal(menu.slotStatus(2, [{ id: 1, key: FAKE_KEY }], settingsWith(), NOW).kind, "not-configured");
});

test("every button of every rendered menu is plain data: under 64 bytes, known to parseCallback, st: prefixed", () => {
  const scenarios = [
    settingsWith(),
    settingsWith({ keyMode: "2", failover: false }),
    settingsWith({ keyMode: "3", ...marked("3", HOUR, "401") }),
    settingsWith(marked("1", HOUR)),
  ];
  for (const env of [ENV, ENV_ONE_KEY, { ADMIN_USER_IDS: "1" }]) {
    for (const s of scenarios) {
      for (const v of [menu.renderMain(s, env, NOW), menu.renderKeys(s, env, NOW)]) {
        for (const d of datas(v)) {
          assert.ok(Buffer.byteLength(d, "utf8") <= 64, d);
          assert.ok(d.startsWith("st:"), d);
          assert.notEqual(menu.parseCallback(d), null, `unknown button data: ${d}`);
        }
        for (const b of v.reply_markup.inline_keyboard.flat()) assert.ok(b.text.length > 0 && b.text.length <= 64, b.text); // CHANGED IN STEP 7: guard back to 64 characters (Step 6 had raised it to 80 for the long alerts button, now shortened)
      }
    }
  }
});

test("menus never contain a full key, only the masked tail", () => {
  const all = [];
  for (const s of [settingsWith(), settingsWith({ keyMode: "2" }), settingsWith(marked("1", HOUR))]) {
    for (const v of [menu.renderMain(s, ENV, NOW), menu.renderKeys(s, ENV, NOW)]) all.push(v.text, ...labels(v), ...datas(v));
  }
  const joined = all.join("\n");
  for (const k of ALL_FAKE_KEYS) assert.ok(!joined.includes(k), "full key leaked");
  for (const tail of ["…1111", "…2222", "…3333"]) assert.ok(joined.includes(tail), tail);
  assert.ok(!/fakekey/i.test(joined));
});

// ---------------------------------------------------------------------------------------
// /settings command
// ---------------------------------------------------------------------------------------

test("command: admin in a private chat gets the menu from ONE strict read, no write, plain text", async () => {
  const ctx = setup();
  const r = await command(ctx, msg());
  assert.equal(r.reads, 1);
  assert.equal(r.writes, 0);
  assert.equal(r.sends.length, 1);
  assert.ok(r.sends[0].text.includes("Scraper key: Auto (now Key 1)"));
  assert.deepEqual(Object.keys(r.sends[0].extra), ["reply_markup"], "no parse_mode or other options");
  assert.equal(r.sends[0].chat, 111);
});

test("command: a second admin (listed in ADMIN_USER_IDS) can open it too", async () => {
  const ctx = setup();
  const r = await command(ctx, msg({ chat: 222, from: 222 }));
  assert.equal(r.sends.length, 1);
  assert.ok(r.sends[0].text.startsWith("⚙️ Settings"));
});

test("command: a non-admin is refused and told their own numeric ID; nothing is read or written", async () => {
  const ctx = setup();
  const r = await command(ctx, msg({ chat: 999, from: 999 }));
  assert.equal(r.reads, 0);
  assert.equal(r.writes, 0);
  assert.equal(r.sends.length, 1);
  assert.ok(r.sends[0].text.includes("admins only"));
  assert.ok(r.sends[0].text.includes("Your Telegram user ID: 999"));
  assert.ok(r.sends[0].text.includes("ADMIN_USER_IDS"));
  assert.equal(r.sends[0].extra, undefined, "plain text, no keyboard");
});

test("command: the user ID in the refusal is the sender's, not the chat's", async () => {
  const ctx = setup();
  const r = await command(ctx, msg({ chat: 555, from: 777 }));
  assert.ok(r.sends[0].text.includes("Your Telegram user ID: 777"));
  assert.ok(!r.sends[0].text.includes("555"));
});

test("command: empty or unset ADMIN_USER_IDS says so (and still shows the user's ID); nobody is an admin", async () => {
  for (const env of [{ SCRAPER_API_KEY: FAKE_KEY }, { ADMIN_USER_IDS: "", SCRAPER_API_KEY: FAKE_KEY }, { ADMIN_USER_IDS: " , ", SCRAPER_API_KEY: FAKE_KEY }]) {
    const ctx = setup({ env });
    const r = await command(ctx, msg({ from: 111 }));
    assert.equal(r.reads, 0);
    assert.equal(r.sends.length, 1);
    assert.ok(r.sends[0].text.includes("ADMIN_USER_IDS is empty"), r.sends[0].text);
    assert.ok(r.sends[0].text.includes("Your Telegram user ID: 111"));
    assert.ok(!r.sends[0].text.includes("Scraper key"), "no menu");
  }
});

test("command: a message without a sender is refused without throwing", async () => {
  const ctx = setup();
  const r = await command(ctx, msg({ noFrom: true }));
  assert.equal(r.sends.length, 1);
  assert.ok(r.sends[0].text.includes("admins only"));
  assert.ok(!r.sends[0].text.includes("Your Telegram user ID"));
  assert.equal(r.reads, 0);
});

test("command in a group or supergroup: one reply, 'Open /settings in a private chat with me.', no read, nothing about admins", async () => {
  for (const type of ["group", "supergroup", "channel"]) {
    for (const from of [111, 999]) {
      const ctx = setup();
      const r = await command(ctx, msg({ type, chat: -100123, from }));
      assert.equal(r.sends.length, 1, `${type}/${from}`);
      assert.equal(r.sends[0].text, "Open /settings in a private chat with me.");
      assert.equal(r.reads, 0);
      assert.equal(r.writes, 0);
    }
  }
});

test("command: strict read failure (error, timeout, no database) shows the message, no menu, writes nothing", async () => {
  const slow = makeFakeDb({ delayMs: 400 }).db;
  const readers = {
    error: () => getSettingsStrict({ db: makeFakeDb({ error: new Error("UNAVAILABLE") }).db }),
    timeout: () => getSettingsStrict({ db: slow, timeoutMs: 30 }),
    noDb: () => getSettingsStrict({ db: null }),
    syncThrow: () => getSettingsStrict({ db: makeFakeDb({ throwSync: new Error("boom") }).db }),
  };
  for (const [name, readSettings] of Object.entries(readers)) {
    const ctx = setup({ readSettings });
    const { result: r } = await captureConsole(() => command(ctx, msg()));
    assert.equal(r.sends.length, 1, name);
    assert.equal(r.sends[0].text, "Couldn't read settings, try again", name);
    assert.equal(r.sends[0].extra, undefined, "no keyboard");
    assert.equal(r.writes, 0, name);
    assert.equal(ctx.w.stats.writes + ctx.w.stats.transactions, 0, name);
  }
});

test("command never throws, even when sending fails", async () => {
  const ctx = setup();
  ctx.deps.tg.sendMessage = async () => { throw new Error("network down"); };
  await captureConsole(() => menu.handleSettingsCommand(msg(), ctx.deps));
  await menu.handleSettingsCommand(null, ctx.deps);
  await menu.handleSettingsCommand({}, ctx.deps);
});

// ---------------------------------------------------------------------------------------
// Button presses: admin check, stale data
// ---------------------------------------------------------------------------------------

test("callbacks: a non-admin gets an alert on EVERY action and nothing is read, written or edited", async () => {
  const ctx = setup({ data: { keyMode: "auto", failover: true } });
  for (const data of ["st:m", "st:ks", "st:k:auto", "st:k:1", "st:k:2", "st:f:0", "st:f:1", "st:x", "st:bogus"]) {
    const r = await press(ctx, data, { from: 999 });
    assert.equal(r.answer.text, "Admins only.", data);
    assert.equal(r.answer.alert, true, data);
    assert.equal(r.edits.length + r.sends.length, 0, data);
    assert.equal(r.reads + r.writes, 0, data);
  }
  assert.equal(ctx.doc().keyMode, "auto");
  assert.equal(ctx.doc().failover, true);
});

test("callbacks: the admin check uses the person who pressed, not the chat (an admin's chat, a stranger's press)", async () => {
  const ctx = setup();
  const r = await press(ctx, "st:f:0", { from: 999, chat: 111 });
  assert.equal(r.answer.text, "Admins only.");
  assert.equal(r.writes, 0);
  const ok = await press(ctx, "st:f:0", { from: 111, chat: -100999 });
  assert.equal(ok.writes, 1, "an admin pressing in any chat is still an admin");
});

test("callbacks: empty ADMIN_USER_IDS means nobody can press anything", async () => {
  const ctx = setup({ env: { SCRAPER_API_KEY: FAKE_KEY } });
  const r = await press(ctx, "st:f:0", { from: 111 });
  assert.equal(r.answer.text, "No admins configured (ADMIN_USER_IDS is empty).");
  assert.equal(r.answer.alert, true);
  assert.equal(r.reads + r.writes + r.edits.length, 0);
});

test("callbacks: a press without a sender is refused", async () => {
  const ctx = setup();
  ctx.calls.length = 0;
  await menu.handleSettingsCallback({ id: "x", data: "st:x", message: { chat: { id: 1 }, message_id: 2 } }, ctx.deps);
  assert.equal(ctx.calls.filter((c) => c.m === "answer").length, 1);
  assert.equal(ctx.calls[0].text, "Admins only.");
  assert.equal(ctx.calls.filter((c) => c.m === "edit").length, 0);
});

test("callbacks: unknown or stale data from an admin gets 'Menu outdated, send /settings', no read, write or edit", async () => {
  const ctx = setup();
  for (const data of ["st:t", "st:p", "st:k:4", "st:f:2", "st:", "st:k:AUTO", "st:m ", "st:toggle_failover", undefined, 42]) {
    const r = await press(ctx, data);
    assert.equal(r.answer.text, "Menu outdated, send /settings", String(data));
    assert.equal(r.answer.alert, true);
    assert.equal(r.reads + r.writes + r.edits.length + r.sends.length, 0, String(data));
  }
});

test("callbacks: a press whose message is gone is 'Menu outdated' too", async () => {
  const ctx = setup();
  const r = await press(ctx, "st:m", { noMessage: true });
  assert.equal(r.answer.text, "Menu outdated, send /settings");
  assert.equal(r.reads + r.writes, 0);
});

// ---------------------------------------------------------------------------------------
// Button presses: navigation and writes
// ---------------------------------------------------------------------------------------

test("st:m and st:ks: one strict read, no write, the message is edited in place with the right view", async () => {
  const ctx = setup();
  const main = await press(ctx, "st:m");
  assert.deepEqual([main.reads, main.writes, main.edits.length, main.sends.length], [1, 0, 1, 0]);
  assert.equal(main.edits[0].chat, 111);
  assert.equal(main.edits[0].msg, 77);
  assert.ok(main.edits[0].text.startsWith("⚙️ Settings"));
  assert.equal(main.answer.text, undefined, "plain answer: just stops the spinner");

  const keys = await press(ctx, "st:ks");
  assert.deepEqual([keys.reads, keys.writes, keys.edits.length], [1, 0, 1]);
  assert.ok(keys.edits[0].text.startsWith("🔑 Scraper key"));
  assert.deepEqual(labels({ reply_markup: keys.edits[0].extra.reply_markup }).slice(0, 2), ["✓ Auto", "1 …1111 ok"]);
});

test("st:k:2: writes ONLY keyMode, updatedBy, updatedAt (merge), then shows the submenu with the check on Key 2", async () => {
  const ctx = setup({ data: { ...marked("1", HOUR), failover: false } });
  const r = await press(ctx, "st:k:2");
  assert.deepEqual([r.reads, r.writes], [1, 1]);
  assert.equal(r.answer.text, "Saved");
  assert.equal(r.answer.alert, false);
  const set = ctx.w.stats.sets[0];
  assert.equal(set.path, "botSettings/global");
  assert.equal(set.merge, true);
  assert.deepEqual(set.data, { keyMode: "2", updatedBy: 111, updatedAt: NOW });
  assert.equal(ctx.doc().keyMode, "2");
  assert.equal(ctx.doc().failover, false, "failover untouched");
  assert.equal(ctx.doc().keys["1"].lastError, "403", "marks untouched");
  assert.equal(ctx.doc().keys["1"].exhaustedAt, NOW - HOUR);
  assert.ok(labels({ reply_markup: r.edits[0].extra.reply_markup }).includes("✓ 2 …2222 ok"));
  assert.ok(labels({ reply_markup: r.edits[0].extra.reply_markup }).includes("1 …1111 exhausted (5h left)"));
});

test("st:k:auto after a pinned key writes keyMode auto", async () => {
  const ctx = setup({ data: { keyMode: "3" } });
  const r = await press(ctx, "st:k:auto");
  assert.equal(r.writes, 1);
  assert.equal(ctx.doc().keyMode, "auto");
  assert.deepEqual(ctx.w.stats.sets[0].data, { keyMode: "auto", updatedBy: 111, updatedAt: NOW });
});

test("st:f:0 / st:f:1: writes ONLY failover, updatedBy, updatedAt, then shows the main menu", async () => {
  const ctx = setup({ data: { keyMode: "2" } });
  const off = await press(ctx, "st:f:0", { from: 222 });
  assert.deepEqual([off.reads, off.writes], [1, 1]);
  assert.deepEqual(ctx.w.stats.sets[0].data, { failover: false, updatedBy: 222, updatedAt: NOW });
  assert.equal(ctx.doc().keyMode, "2", "keyMode untouched");
  assert.ok(off.edits[0].text.includes("Auto-failover: OFF"));
  assert.deepEqual(datas({ reply_markup: off.edits[0].extra.reply_markup }), ["st:ks", "st:f:1", "st:a:0", "st:p:1", "st:test", "st:x"]); // CHANGED IN STEP 7: + st:p:1; CHANGED IN STEP 8: + st:test

  const on = await press(ctx, "st:f:1");
  assert.equal(on.writes, 1);
  assert.equal(ctx.doc().failover, true);
  assert.ok(on.edits[0].text.includes("Auto-failover: ON"));
});

test("ABSOLUTE actions: pressing 'failover off' twice (or a stale button) gives the same state and writes once", async () => {
  const ctx = setup();
  const first = await press(ctx, "st:f:0");
  assert.equal(first.writes, 1);
  assert.equal(ctx.doc().failover, false);
  const second = await press(ctx, "st:f:0");
  assert.equal(second.writes, 0, "nothing to change, nothing written");
  assert.equal(second.answer.text, undefined);
  assert.equal(ctx.doc().failover, false, "still off, NOT toggled back on");
  const third = await press(ctx, "st:f:0");
  assert.equal(third.writes, 0);
  assert.equal(ctx.doc().failover, false);
  // and the same for the key
  await press(ctx, "st:k:2");
  const again = await press(ctx, "st:k:2");
  assert.equal(again.writes, 0);
  assert.equal(ctx.doc().keyMode, "2");
});

test("first ever write on a MISSING settings document creates it with merge (never update)", async () => {
  const ctx = setup({ data: undefined });
  assert.equal(ctx.doc(), undefined);
  const r = await press(ctx, "st:k:3");
  assert.equal(r.writes, 1);
  assert.deepEqual(ctx.doc(), { keyMode: "3", updatedBy: 111, updatedAt: NOW });
  assert.equal(ctx.w.stats.sets[0].merge, true);
});

test("the menu writes nothing but keyMode, failover, updatedBy, updatedAt: never marks, alerts or tiers", async () => {
  const ctx = setup({ data: { ...marked("2", HOUR, "401"), alertsOn: false, paused: true, lastAlertAt: NOW - 5 } });
  for (const d of ["st:k:1", "st:k:2", "st:k:3", "st:k:auto", "st:f:0", "st:f:1", "st:m", "st:ks", "st:x"]) await press(ctx, d);
  const allowed = new Set(["keyMode", "failover", "updatedBy", "updatedAt"]);
  assert.ok(ctx.w.stats.sets.length >= 6);
  for (const s of ctx.w.stats.sets) {
    assert.equal(s.merge, true);
    assert.equal(s.path, "botSettings/global");
    for (const k of Object.keys(s.data)) assert.ok(allowed.has(k), `unexpected field written: ${k}`);
  }
  assert.equal(ctx.w.stats.transactions, 0);
  const d = ctx.doc();
  assert.equal(d.keys["2"].lastError, "401");
  assert.equal(d.alertsOn, false);
  assert.equal(d.paused, true);
  assert.equal(d.lastAlertAt, NOW - 5);
});

test("a key that is not configured is refused with an alert naming the env var; no read, write or edit", async () => {
  const ctx = setup({ env: ENV_ONE_KEY });
  const r2 = await press(ctx, "st:k:2");
  assert.equal(r2.answer.text, "Key 2 is not configured: set SCRAPER_API_KEY_2 in Vercel");
  assert.equal(r2.answer.alert, true);
  assert.equal(r2.reads + r2.writes + r2.edits.length, 0);
  const r3 = await press(ctx, "st:k:3");
  assert.equal(r3.answer.text, "Key 3 is not configured: set SCRAPER_API_KEY_3 in Vercel");
  assert.equal(ctx.doc(), undefined, "document still absent");
  // Auto and the configured key are fine
  assert.equal((await press(ctx, "st:k:1")).writes, 1);
  assert.equal((await press(ctx, "st:k:auto")).writes, 1);
});

test("selecting an exhausted or invalid (but configured) key is allowed: failover rules decide what really runs", async () => {
  const ctx = setup({ data: marked("1", HOUR) });
  const r = await press(ctx, "st:k:1");
  assert.equal(r.writes, 1);
  assert.equal(ctx.doc().keyMode, "1");
  assert.ok(r.edits[0].extra.reply_markup.inline_keyboard.flat().some((b) => b.text === "✓ 1 …1111 exhausted (5h left)"));
});

// ---------------------------------------------------------------------------------------
// Strict read and write failures
// ---------------------------------------------------------------------------------------

test("strict read failure on a press: alert 'Couldn't read settings, try again', NOTHING written, menu left alone", async () => {
  const readers = {
    error: () => getSettingsStrict({ db: makeFakeDb({ error: new Error("UNAVAILABLE") }).db }),
    timeout: () => getSettingsStrict({ db: makeFakeDb({ delayMs: 400 }).db, timeoutMs: 30 }),
    noDb: () => getSettingsStrict({ db: null }),
  };
  for (const [name, readSettings] of Object.entries(readers)) {
    const ctx = setup({ readSettings });
    for (const d of ["st:m", "st:ks", "st:k:2", "st:k:auto", "st:f:0", "st:f:1"]) {
      const { result: r } = await captureConsole(() => press(ctx, d));
      assert.equal(r.answer.text, "Couldn't read settings, try again", `${name} ${d}`);
      assert.equal(r.answer.alert, true);
      assert.equal(r.edits.length + r.sends.length, 0, `${name} ${d}: the menu is not touched`);
      assert.equal(r.writes, 0, `${name} ${d}`);
    }
    assert.equal(ctx.w.stats.writes + ctx.w.stats.transactions, 0, name);
    assert.equal(ctx.doc(), undefined, name);
  }
});

test("the strict read does NOT fall back to defaults: a failing read never lets a write through", async () => {
  // Document says failover is OFF, but the read fails. A fail-open read would show ON and
  // "st:f:0" would then look like a change. Here nothing may be written at all.
  const ctx = setup({ data: { failover: false }, readSettings: () => getSettingsStrict({ db: makeFakeDb({ error: new Error("x") }).db }) });
  const { result: r } = await captureConsole(() => press(ctx, "st:f:1"));
  assert.equal(r.writes, 0);
  assert.equal(ctx.doc().failover, false);
});

test("save failure: alert, no edit, and the shown state is not claimed to have changed", async () => {
  const ctx = setup({ dbOpts: { failSet: new Error("PERMISSION_DENIED") } });
  const { result: r } = await captureConsole(() => press(ctx, "st:f:0"));
  assert.equal(r.answer.text, "Couldn't save the setting, try again");
  assert.equal(r.answer.alert, true);
  assert.equal(r.edits.length + r.sends.length, 0);
  assert.equal(ctx.doc(), undefined);
});

// ---------------------------------------------------------------------------------------
// Editing the message
// ---------------------------------------------------------------------------------------

test("'message is not modified' is handled quietly: the callback is answered, no error, no re-send", async () => {
  const ctx = setup({ edit: () => ({ ok: false, error_code: 400, description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message" }) });
  const { result: r, logs } = await captureConsole(() => press(ctx, "st:m"));
  assert.equal(r.edits.length, 1);
  assert.equal(r.sends.length, 0, "no new message");
  assert.equal(r.answer.alert, false);
  assert.equal(logs.length, 0, `nothing logged, got: ${logs.join(" | ")}`);
});

test("pressing the already-selected key (same view again) hits 'not modified' and stays quiet", async () => {
  const ctx = setup({ data: { keyMode: "2" }, edit: () => ({ ok: false, description: "Bad Request: message is not modified" }) });
  const { result: r, logs } = await captureConsole(() => press(ctx, "st:k:2"));
  assert.equal(r.writes, 0);
  assert.equal(r.sends.length, 0);
  assert.equal(logs.length, 0);
});

test("any OTHER edit failure re-sends the menu as a new message (same text and keyboard)", async () => {
  for (const description of ["Bad Request: message to edit not found", "Bad Request: message can't be edited", "request timed out"]) {
    const ctx = setup({ edit: () => ({ ok: false, description }) });
    const r = await press(ctx, "st:ks");
    assert.equal(r.edits.length, 1, description);
    assert.equal(r.sends.length, 1, description);
    assert.equal(r.sends[0].chat, 111);
    assert.equal(r.sends[0].text, r.edits[0].text);
    assert.deepEqual(r.sends[0].extra, r.edits[0].extra);
  }
});

test("close: the message becomes 'Settings closed' with no buttons; no read, no write; one answer", async () => {
  const ctx = setup();
  const r = await press(ctx, "st:x");
  assert.deepEqual([r.reads, r.writes], [0, 0]);
  assert.equal(r.edits.length, 1);
  assert.equal(r.edits[0].text, "Settings closed");
  assert.deepEqual(r.edits[0].extra.reply_markup, { inline_keyboard: [] });
  assert.equal(r.sends.length, 0);
});

test("close: if the edit fails nothing new is sent", async () => {
  const ctx = setup({ edit: () => ({ ok: false, description: "Bad Request: message to edit not found" }) });
  const r = await press(ctx, "st:x");
  assert.equal(r.sends.length, 0);
});

test("callback handler never throws and always answers, even when Telegram calls blow up", async () => {
  const ctx = setup();
  ctx.deps.tg.editMessageText = async () => { throw new Error("socket hang up"); };
  const { result: r } = await captureConsole(() => press(ctx, "st:m"));
  assert.equal(r.answer.alert, false, "answered once, early, so the button spinner stopped");
  assert.equal(r.sends.length, 1, "a failed edit re-sends the menu as a new message");
  // an unexpected error before any answer still produces exactly one (alert) answer
  const early = setup({ readSettings: () => { throw new Error("sync boom"); } });
  const { result: e } = await captureConsole(() => press(early, "st:ks"));
  assert.equal(e.answer.alert, true);
  const broken = setup();
  broken.deps.tg.answerCallbackQuery = async () => { throw new Error("answer failed"); };
  await captureConsole(() => menu.handleSettingsCallback(cq("st:m"), broken.deps));
});

// ---------------------------------------------------------------------------------------
// Plain text, secrets
// ---------------------------------------------------------------------------------------

test("no parse_mode anywhere: not on sends, not on edits", async () => {
  const ctx = setup();
  await command(ctx, msg());
  await press(ctx, "st:ks");
  await press(ctx, "st:k:2");
  await press(ctx, "st:f:0");
  await press(ctx, "st:x");
  for (const c of ctx.calls) assert.ok(!c.extra || !("parse_mode" in c.extra), JSON.stringify(c.extra));
});

test("no full key in any message, answer or log, including when an error message contains one", async () => {
  const leaky = new Error(`request failed: https://x/?api_key=${FAKE_KEY}&other=1 and ${FAKE_KEY_2}`);
  const ctx = setup({ readSettings: () => Promise.reject(leaky) });
  const { logs } = await captureConsole(async () => {
    await command(ctx, msg());
    await press(ctx, "st:ks");
    const ok = setup({ data: marked("1", HOUR, "401") });
    await command(ok, msg());
    await press(ok, "st:ks");
    await press(ok, "st:k:2");
    await press(ok, "st:f:0");
    ctx.calls.push(...ok.calls);
  });
  const seen = JSON.stringify(ctx.calls) + logs.join("\n");
  for (const k of ALL_FAKE_KEYS) assert.ok(!seen.includes(k), scrub(seen).slice(0, 200));
  assert.ok(!/api_key=fake/i.test(seen));
  assert.ok(logs.some((l) => l.includes("Strict read failed")), "the failure itself is still logged");
});
