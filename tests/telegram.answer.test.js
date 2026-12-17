"use strict";
// STEP 5: answerCallbackQuery(id, text?, showAlert=false) on the REAL routing/lib/telegram.js,
// and proof that admin alerts go out as plain text (they mention SCRAPER_API_KEY_2, whose
// underscores would break Markdown). node-fetch is stubbed; ./env is stubbed so the real
// .env is never read.

const test = require("node:test");
const assert = require("node:assert/strict");
const sf = require("./stubFetch");
const { stubModule } = require("./stubModules");

stubModule("routing/lib/env.js", {});
process.env.BOT_TOKEN = "TESTTOKEN";

const bodies = [];
const methods = [];
function respond() {
  sf.reset((url, opts) => {
    methods.push(String(url).split("/").pop());
    bodies.push(JSON.parse(opts.body));
    return sf.makeResponse(200, "", { json: { ok: true } });
  });
  bodies.length = 0;
  methods.length = 0;
}

const tg = require("../routing/lib/telegram");
const { sendToAdmins } = require("../routing/lib/alerts");
const { createKeySession } = require("../routing/lib/scraperKeys");
const { defaultSettings } = require("../routing/lib/settingsStore");

test("answerCallbackQuery(id): the body is exactly what it was before Step 5", async () => {
  respond();
  await tg.answerCallbackQuery("abc");
  assert.deepEqual(methods, ["answerCallbackQuery"]);
  assert.deepEqual(bodies[0], { callback_query_id: "abc" });
  assert.equal(JSON.stringify(bodies[0]), '{"callback_query_id":"abc"}');
});

test("answerCallbackQuery(id, text): a toast (no show_alert)", async () => {
  respond();
  await tg.answerCallbackQuery("abc", "Saved");
  assert.deepEqual(bodies[0], { callback_query_id: "abc", text: "Saved" });
});

test("answerCallbackQuery(id, text, true): a modal alert", async () => {
  respond();
  await tg.answerCallbackQuery("abc", "Admins only.", true);
  assert.deepEqual(bodies[0], { callback_query_id: "abc", text: "Admins only.", show_alert: true });
});

test("answerCallbackQuery: showAlert without text, empty or non-string text sends nothing extra; text is capped at 200 chars", async () => {
  respond();
  await tg.answerCallbackQuery("a", undefined, true);
  await tg.answerCallbackQuery("b", "", true);
  await tg.answerCallbackQuery("c", 42, true);
  await tg.answerCallbackQuery("d", "x".repeat(500));
  assert.deepEqual(bodies[0], { callback_query_id: "a" });
  assert.deepEqual(bodies[1], { callback_query_id: "b" });
  assert.deepEqual(bodies[2], { callback_query_id: "c" });
  assert.equal(bodies[3].text.length, 200);
  for (const b of bodies) assert.ok(!("parse_mode" in b));
});

test("answerCallbackQuery still swallows network errors like before", async () => {
  sf.reset(() => { throw new Error("offline"); });
  const { result } = await sf.captureConsole(() => tg.answerCallbackQuery("abc", "x", true));
  assert.equal(result, undefined);
});

test("editMessageText for the menu: plain text, only chat/message/text/reply_markup", async () => {
  respond();
  await tg.editMessageText(1, 2, "hello", { reply_markup: { inline_keyboard: [] } });
  assert.deepEqual(Object.keys(bodies[0]).sort(), ["chat_id", "message_id", "reply_markup", "text"]);
});

test("admin alerts mentioning SCRAPER_API_KEY_2 reach Telegram as PLAIN text: no parse_mode, underscores intact", async () => {
  respond();
  const settings = { ...defaultSettings(), keyMode: "2", failover: true };
  const env = { SCRAPER_API_KEY: sf.FAKE_KEY, SCRAPER_API_KEY_2: sf.FAKE_KEY_2 };
  // Key 2 answers 401 (invalid), so the alert says "check the env var SCRAPER_API_KEY_2".
  const session = await createKeySession({
    env,
    readSettings: async () => settings,
    store: { markFailure: async () => {}, clearMark: async () => {}, claimAlert: async () => true },
    notify: (adminId, text) => tg.sendMessage(adminId, text), // the real sendMessage, over the stubbed fetch
    adminIds: ["111"],
  });
  const ctx = { switches: 0 };
  session.reportFailure(session.current().id, 401, ctx);
  await session.flush();

  assert.equal(bodies.length, 1);
  assert.deepEqual(methods, ["sendMessage"]);
  const b = bodies[0];
  assert.equal(b.chat_id, "111");
  assert.ok(b.text.includes("SCRAPER_API_KEY_2"), b.text);
  assert.ok(b.text.includes("invalid"));
  assert.ok(!("parse_mode" in b), "no parse_mode, so the underscores cannot break the message");
  assert.ok(!("entities" in b));
  assert.ok(b.text.includes("…2222"), "masked tail only");
  for (const k of sf.ALL_FAKE_KEYS) assert.ok(!JSON.stringify(b).includes(k));
});

test("sendToAdmins with the DEFAULT sender: the text is sent unchanged and without parse_mode", async () => {
  respond();
  const text = "⚠️ Key 2 …2222 invalid: check the env var SCRAPER_API_KEY_2. Switched to Key 1 …1111.";
  await sendToAdmins(text, { adminIds: ["111", "222"] });
  assert.equal(bodies.length, 2);
  for (const b of bodies) {
    assert.equal(b.text, text);
    assert.ok(!("parse_mode" in b));
  }
});
