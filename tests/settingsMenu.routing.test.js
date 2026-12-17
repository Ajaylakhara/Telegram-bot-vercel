"use strict";
// STEP 5: the real api/webhook.js and routing/lib/callbacks.js, with Firebase, Telegram, sharp,
// the scraper, inventory, Mailchimp and the website flow replaced by stubs. The real
// settingsMenu, settingsStore, alerts and scraperKeys run on top of a fake Firestore.
//
// Proves the ROUTING: /settings is matched after the allow-list and dedup but before the mode
// guard, never touches userModes, and "st:" buttons are answered once, before the generic answer.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const sf = require("./stubFetch");
const { stubModule, stubPackage, ROOT } = require("./stubModules");
const { makeWritableDb } = require("./fakeDb");

// ---- environment (fake values only) ----
process.env.ALLOWED_CHAT_IDS = "111,222,333,-1001";
process.env.ADMIN_USER_IDS = "111,222";
process.env.SCRAPER_API_KEY = sf.FAKE_KEY;
process.env.SCRAPER_API_KEY_2 = sf.FAKE_KEY_2;
delete process.env.SCRAPER_API_KEY_3;
delete process.env.TELEGRAM_WEBHOOK_SECRET;

// ---- fake Firestore that records every collection touched ----
const app = { touched: [], seenUpdates: new Set(), userModes: new Map(), w: null };
function resetApp(settingsData) {
  app.touched = [];
  app.seenUpdates = new Set();
  app.w = makeWritableDb({ data: settingsData });
  app.userModesReads = 0;
}
const db = {
  collection(name) {
    app.touched.push(name);
    if (name === "botSettings") return app.w.db.collection(name);
    return {
      doc(id) {
        return {
          async get() {
            if (name === "userModes") app.userModesReads += 1;
            return { exists: false, data: () => undefined };
          },
          async set() {},
          async delete() {},
          async create() {
            if (name === "processedUpdates") {
              if (app.seenUpdates.has(id)) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
              app.seenUpdates.add(id);
            }
          },
        };
      },
      where() { return { limit() { return { get: async () => ({ empty: true, docs: [] }) }; } }; },
    };
  },
  batch() { return { delete() {}, commit: async () => {} }; },
  // CHANGED IN STEP 8: the test cooldown (claimTest) is a transaction on botSettings/global.
  runTransaction: (fn) => app.w.db.runTransaction(fn),
};

// ---- fake Telegram ----
const tgCalls = [];
const telegramStub = {
  TG_API: "https://example.invalid",
  sendMessage: async (chatId, text, extra) => { tgCalls.push({ m: "send", chatId, text, extra }); return { ok: true }; },
  answerCallbackQuery: async (...args) => { tgCalls.push({ m: "answer", args }); },
  editMessageText: async (chatId, msgId, text, extra) => { tgCalls.push({ m: "edit", chatId, msgId, text, extra }); return { ok: true }; },
  editMessageReplyMarkup: async () => ({ ok: true }),
  sendPhoto: async () => ({ ok: true }),
  sendPhotoBuffer: async () => ({ ok: true }),
  sendDocument: async () => ({ ok: true }),
};

stubModule("routing/lib/firebase.js", { db, isFirebaseReady: true });
stubModule("routing/lib/telegram.js", telegramStub);
stubModule("routing/lib/env.js", {});
stubModule("routing/lib/image.js", { squareImage: async () => null, sendSquarePhoto: async () => ({ ok: true }) });
stubModule("routing/lib/scraper.js", { scrapeProduct: async () => ({}), sleep: async () => {} });
stubModule("routing/lib/inventory.js", { isInventoryMessage: () => false, handleInventoryMessage: async () => {} });
stubModule("routing/lib/mailchimpFlow.js", { mailchimpErrorMessage: () => "", createMailchimpDraftFlow: async () => {} });
stubModule("routing/lib/website.js", { sitePreviewFlow: async () => {}, websitePreviewFlow: async () => {}, siteConfigured: () => false, handleSiteCallback: async () => {} });
// CHANGED IN STEP 8: waitUntil now records its promises so a test can wait for the background work.
const background = [];
stubPackage("@vercel/functions", { waitUntil: (p) => { background.push(Promise.resolve(p).catch(() => {})); return p; } });

const handler = require("../api/webhook.js");

// ---- helpers ----
let nextUpdate = 1000;
function mkRes() {
  const r = { code: null, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.send = (b) => { r.body = b; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
async function post(body) {
  tgCalls.length = 0;
  const res = mkRes();
  await handler({ method: "POST", headers: {}, body }, res);
  assert.equal(res.code, 200);
  return res;
}
const cmd = (text, { chat = 111, from = 111, type = "private", update } = {}) => ({
  update_id: update || nextUpdate++,
  message: { text, chat: { id: chat, type }, from: { id: from } },
});
const press = (data, { chat = 111, from = 111, msg = 50 } = {}) => ({
  update_id: nextUpdate++,
  callback_query: { id: `cb${nextUpdate}`, data, from: { id: from }, message: { chat: { id: chat, type: "private" }, message_id: msg } },
});
const sent = () => tgCalls.filter((c) => c.m === "send");
const answers = () => tgCalls.filter((c) => c.m === "answer");
const edits = () => tgCalls.filter((c) => c.m === "edit");
const userModesUsed = () => app.touched.includes("userModes");

// ---------------------------------------------------------------------------------------

test("/settings: an admin with NO saved mode gets the menu (not 'Please use /start'), and userModes is never touched", async () => {
  resetApp();
  await post(cmd("/settings"));
  assert.equal(sent().length, 1);
  assert.ok(sent()[0].text.includes("⚙️ Settings"));
  assert.ok(!sent().some((c) => /use \/start/i.test(c.text)));
  assert.equal(userModesUsed(), false, "userModes was touched");
  assert.equal(app.userModesReads, 0);
  assert.ok(app.touched.includes("botSettings"));
  assert.equal(app.w.stats.reads, 1);
  assert.equal(app.w.stats.writes, 0);
  assert.ok(sent()[0].extra.reply_markup.inline_keyboard.length === 6, "key, failover, alerts, pause, test, close (alerts row: Step 6; pause row: Step 7; test row: Step 8, CHANGED IN STEP 8)");
  assert.ok(!("parse_mode" in sent()[0].extra));
});

test("/settings@BotName and trailing text work, mixed case too", async () => {
  for (const t of ["/settings@Some_Bot", "/Settings", "  /settings  ", "/settings please"]) {
    resetApp();
    await post(cmd(t));
    assert.equal(sent().length, 1, t);
    assert.ok(sent()[0].text.includes("⚙️ Settings"), t);
    assert.equal(userModesUsed(), false, t);
  }
});

test("/settings by a non-admin: refusal with their own numeric ID; nothing read from botSettings, userModes untouched", async () => {
  resetApp();
  await post(cmd("/settings", { chat: 333, from: 333 }));
  assert.equal(sent().length, 1);
  assert.ok(sent()[0].text.includes("Your Telegram user ID: 333"));
  assert.ok(sent()[0].text.includes("admins only"));
  assert.equal(userModesUsed(), false);
  assert.equal(app.w.stats.reads + app.w.stats.writes, 0);
});

test("/settings with ADMIN_USER_IDS empty: says so; nobody gets the menu", async () => {
  const saved = process.env.ADMIN_USER_IDS;
  try {
    for (const v of ["", undefined]) {
      if (v === undefined) delete process.env.ADMIN_USER_IDS; else process.env.ADMIN_USER_IDS = v;
      resetApp();
      await post(cmd("/settings", { chat: 111, from: 111 }));
      assert.equal(sent().length, 1);
      assert.ok(sent()[0].text.includes("ADMIN_USER_IDS is empty"));
      assert.ok(sent()[0].text.includes("Your Telegram user ID: 111"));
      assert.equal(userModesUsed(), false);
    }
  } finally {
    process.env.ADMIN_USER_IDS = saved;
  }
});

test("/settings in a group: ONE reply 'Open /settings in a private chat with me.', no settings read, userModes untouched", async () => {
  for (const from of [111, 333]) {
    resetApp();
    await post(cmd("/settings", { chat: -1001, from, type: "supergroup" }));
    assert.equal(sent().length, 1);
    assert.equal(sent()[0].text, "Open /settings in a private chat with me.");
    assert.equal(userModesUsed(), false);
    assert.equal(app.w.stats.reads, 0);
  }
});

test("/settings from a chat that is NOT in ALLOWED_CHAT_IDS is ignored like everything else", async () => {
  resetApp();
  await post(cmd("/settings", { chat: 999, from: 111 }));
  assert.equal(sent().length, 0);
  assert.equal(app.w.stats.reads, 0);
});

test("/settings goes through dedup: the same update_id twice opens ONE menu", async () => {
  resetApp();
  await post(cmd("/settings", { update: 777001 }));
  assert.equal(sent().length, 1);
  await post(cmd("/settings", { update: 777001 }));
  assert.equal(sent().length, 0, "duplicate update ignored");
  assert.equal(app.w.stats.reads, 1);
});

test("Firestore unreadable: /settings says 'Couldn't read settings, try again' and writes nothing", async () => {
  resetApp();
  const broken = { collection: (n) => ({ doc: () => ({ get: () => Promise.reject(new Error("UNAVAILABLE")) }) }) };
  const origCollection = db.collection;
  db.collection = (name) => (name === "botSettings" ? broken.collection(name) : origCollection(name));
  try {
    await sf.captureConsole(() => post(cmd("/settings")));
  } finally {
    db.collection = origCollection;
  }
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].text, "Couldn't read settings, try again");
  assert.equal(app.w.stats.writes, 0);
});

test("regression: ordinary text from a user with no mode still gets 'Please use /start' and DOES read userModes", async () => {
  resetApp();
  await post(cmd("hello there", { chat: 333, from: 333 }));
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].text, "Please use /start to select a mode first.");
  assert.equal(userModesUsed(), true);
});

test("regression: /start still shows the mode keyboard", async () => {
  resetApp();
  await post(cmd("/start", { chat: 333, from: 333 }));
  assert.equal(sent()[0].text, "Please select a mode:");
});

test("order in webhook.js: allow-list, then dedup, then /settings, then the mode guard", () => {
  const src = fs.readFileSync(path.join(ROOT, "api/webhook.js"), "utf8");
  const at = (needle) => {
    const i = src.indexOf(needle);
    assert.ok(i > 0, `missing: ${needle}`);
    return i;
  };
  const allow = at("!isAllowedChat(incomingChatId)");
  const dedup = at('db.collection("processedUpdates").doc(String(updateId)).create');
  const settings = at("isSettingsCommand(message)");
  const modeRead = at('db.collection("userModes").doc(String(chatId)).get()');
  const modeGuard = at("Please use /start to select a mode first.");
  assert.ok(allow < dedup && dedup < settings && settings < modeRead && modeRead < modeGuard);
  assert.equal((src.match(/handleSettingsCommand\(/g) || []).length, 1);
});

test("the health endpoint is unchanged by Step 5", async () => {
  tgCalls.length = 0;
  const res = mkRes();
  await handler({ method: "GET", headers: {} }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(Object.keys(res.body.env), [
    "BOT_TOKEN", "FIREBASE_PROJECT_ID", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY", "SCRAPER_API_KEY",
    "MAILCHIMP_API_KEY", "MAILCHIMP_LIST_ID", "SITE_URL", "SITE_API_SECRET", "ALLOWED_CHAT_IDS",
  ]);
});

// ---------------------------------------------------------------------------------------
// Callbacks through the real handleCallbackQuery
// ---------------------------------------------------------------------------------------

test("st: button by an admin: answered ONCE (by the menu, not the generic answer), message edited, userModes untouched", async () => {
  resetApp();
  await post(press("st:ks"));
  assert.equal(answers().length, 1, "Telegram allows one answer per callback");
  assert.equal(answers()[0].args[1], undefined, "a plain answer: no text, it just stops the spinner");
  assert.equal(edits().length, 1);
  assert.ok(edits()[0].text.startsWith("🔑 Scraper key"));
  assert.equal(edits()[0].chatId, 111);
  assert.equal(edits()[0].msgId, 50);
  assert.equal(userModesUsed(), false);
  assert.equal(app.w.stats.reads, 1);
});

test("st: the callback is answered BEFORE any other work needs it: the answer is the first Telegram call", async () => {
  resetApp();
  await post(press("st:f:0"));
  const first = tgCalls[0];
  assert.equal(first.m, "answer");
  assert.equal(app.w.doc().failover, false);
  assert.equal(app.w.doc().updatedBy, 111);
  assert.equal(userModesUsed(), false);
});

test("st: button by a non-admin (even in an admin's chat): alert, nothing read, written or edited", async () => {
  resetApp({ failover: true });
  for (const data of ["st:f:0", "st:k:2", "st:m", "st:x"]) {
    await post(press(data, { chat: 111, from: 333 }));
    assert.equal(answers().length, 1);
    assert.deepEqual(answers()[0].args.slice(1), ["Admins only.", true]);
    assert.equal(edits().length, 0);
  }
  assert.equal(app.w.stats.reads + app.w.stats.writes, 0);
  assert.equal(app.w.doc().failover, true);
});

test("st: stale button data: 'Menu outdated, send /settings' as an alert", async () => {
  resetApp();
  await post(press("st:pause"));
  assert.deepEqual(answers()[0].args.slice(1), ["Menu outdated, send /settings", true]);
  assert.equal(edits().length, 0);
});

test("st: unconfigured key (Key 3 here) refused with the env var in the alert; no write", async () => {
  resetApp();
  await post(press("st:k:3"));
  assert.deepEqual(answers()[0].args.slice(1), ["Key 3 is not configured: set SCRAPER_API_KEY_3 in Vercel", true]);
  assert.equal(app.w.stats.writes, 0);
});

test("st: a full admin session: pick Key 2, failover off, pressing OFF again changes nothing, close", async () => {
  resetApp();
  await post(press("st:k:2"));
  assert.equal(app.w.doc().keyMode, "2");
  await post(press("st:f:0"));
  assert.equal(app.w.doc().failover, false);
  const writesBefore = app.w.stats.writes;
  await post(press("st:f:0"));
  assert.equal(app.w.stats.writes, writesBefore, "second 'off' wrote nothing");
  assert.equal(app.w.doc().failover, false);
  await post(press("st:x"));
  assert.equal(edits()[0].text, "Settings closed");
  assert.equal(userModesUsed(), false);
  for (const s of app.w.stats.sets) assert.deepEqual(Object.keys(s.data).filter((k) => !["keyMode", "failover", "updatedBy", "updatedAt"].includes(k)), []);
});

test("regression: non-settings buttons keep the generic single-argument answer (mode select, change mode)", async () => {
  resetApp();
  await post(press("change_mode", { chat: 333, from: 333 }));
  assert.equal(answers().length, 1);
  assert.equal(answers()[0].args.length, 1, "answerCallbackQuery(cq.id) exactly as before");
  assert.equal(edits()[0].text, "Please select a mode:");
});

test("routing order in callbacks.js: the st: branch comes BEFORE the first answerCallbackQuery", () => {
  const src = fs.readFileSync(path.join(ROOT, "routing/lib/callbacks.js"), "utf8");
  const st = src.indexOf('data.startsWith("st:")');
  const answer = src.indexOf("await answerCallbackQuery(cq.id)");
  assert.ok(st > 0 && answer > 0 && st < answer);
  assert.equal((src.match(/answerCallbackQuery\(cq\.id\)/g) || []).length, 1, "the generic answer is still the only one");
});

test("no full key in anything sent to Telegram or written to Firestore during the whole routing suite", async () => {
  resetApp();
  const { logs } = await sf.captureConsole(async () => {
    await post(cmd("/settings"));
    await post(press("st:ks"));
    await post(press("st:k:2"));
    await post(press("st:f:0"));
  });
  const all = JSON.stringify(tgCalls) + JSON.stringify(app.w.stats.sets) + JSON.stringify(app.w.doc() || {}) + logs.join("\n");
  for (const k of sf.ALL_FAKE_KEYS) assert.ok(!all.includes(k));
});

// ---- STEP 6: the Admin alerts button through the real webhook and callbacks ----

test("st:a:0 through the webhook: answered once by the menu, alertsOn written, userModes untouched; a non-admin is refused", async () => {
  resetApp();
  await post(press("st:a:0"));
  assert.equal(answers().length, 1);
  assert.equal(app.w.doc().alertsOn, false);
  assert.deepEqual(Object.keys(app.w.stats.sets[0].data).sort(), ["alertsOn", "updatedAt", "updatedBy"]);
  assert.ok(edits()[0].text.includes("Admin alerts: OFF"));
  assert.equal(userModesUsed(), false);

  await post(press("st:a:1", { from: 333 }));
  assert.deepEqual(answers()[0].args.slice(1), ["Admins only.", true]);
  assert.equal(app.w.doc().alertsOn, false, "unchanged by the non-admin");
});

// ---- STEP 7: the Pause button through the real webhook and callbacks ----

test("st:p:1 through the webhook: answered once (toast), paused + pausedAt written together, banner shown, userModes untouched; repeat keeps pausedAt; non-admin refused", async () => {
  resetApp();
  await post(press("st:p:1"));
  assert.equal(answers().length, 1, "one answer per callback");
  assert.deepEqual(answers()[0].args.slice(1), ["Bot paused. Press again to resume", false]); // a toast, not a modal alert
  const d = app.w.doc();
  assert.equal(d.paused, true);
  assert.equal(typeof d.pausedAt, "number");
  assert.deepEqual(Object.keys(app.w.stats.sets[0].data).sort(), ["paused", "pausedAt", "updatedAt", "updatedBy"]);
  assert.ok(edits()[0].text.startsWith("⏸️ BOT IS PAUSED since "));
  assert.equal(userModesUsed(), false);

  const first = d.pausedAt;
  tgCalls.length = 0;
  const writesBefore = app.w.stats.writes;
  await post(press("st:p:1"));
  assert.equal(app.w.stats.writes, writesBefore, "pressing ON again writes nothing");
  assert.equal(app.w.doc().pausedAt, first, "pausedAt is not overwritten");

  tgCalls.length = 0;
  await post(press("st:p:0", { from: 333 }));
  assert.deepEqual(answers()[0].args.slice(1), ["Admins only.", true]);
  assert.equal(app.w.doc().paused, true, "unchanged by the non-admin");

  tgCalls.length = 0;
  await post(press("st:p:0"));
  assert.equal(app.w.doc().paused, false);
  assert.equal(app.w.doc().pausedAt, null);
  assert.ok(!edits()[0].text.includes("BOT IS PAUSED"));
});

// ---- STEP 8: the Test scraper button through the real webhook and callbacks ----

test("st:test through the webhook: answered once ('Testing...'), the work runs in waitUntil, the menu message is edited with the results, userModes untouched; 2nd press refused; non-admin refused", async () => {
  resetApp();
  sf.reset(() => sf.makeResponse(200, "ok"));
  background.length = 0;
  await post(press("st:test"));
  assert.equal(answers().length, 1);
  assert.deepEqual(answers()[0].args.slice(1), ["Testing...", false]);
  assert.equal(background.length, 1, "the work was handed to waitUntil, like mc_confirm");
  await Promise.all(background);
  assert.equal(sf.calls.length, 2, "one request per configured key (this suite has two keys)");
  assert.equal(edits().length, 1);
  assert.equal(edits()[0].chatId, 111);
  assert.equal(edits()[0].msgId, 50);
  assert.ok(edits()[0].text.startsWith("🧪 Scraper test"));
  assert.ok(!("parse_mode" in edits()[0].extra));
  assert.equal(userModesUsed(), false);
  assert.equal(app.w.stats.reads, 0, "no settings read");
  assert.equal(app.w.stats.transactions, 1);
  assert.equal(typeof app.w.doc().lastTestAt, "number");

  // the very next press is inside the cooldown
  sf.calls.length = 0;
  background.length = 0;
  await post(press("st:test"));
  assert.match(answers()[0].args[1], /^Test ran \d+ s ago\. Try again in \d+ s\.$/);
  assert.equal(answers()[0].args[2], true);
  assert.equal(sf.calls.length, 0);
  assert.equal(background.length, 0);

  await post(press("st:test", { from: 333 }));
  assert.deepEqual(answers()[0].args.slice(1), ["Admins only.", true]);
  assert.equal(sf.calls.length, 0);
});
