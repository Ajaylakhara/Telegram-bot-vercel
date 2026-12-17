"use strict";
// STEP 7: the pause GATE in the four scrape flows, run for real through api/webhook.js:
//   standardProductFlow, mailPreviewFlow (webhook.js), websitePreviewFlow (website.js) and
//   handleInventoryMessage (inventory.js).
//
// Real: webhook.js, callbacks.js, website.js, inventory.js, scraper.js, scraperKeys.js,
//       settingsStore.js, settingsMenu.js, pauseGate.js, parser/format.
// Stubbed: node-fetch (records every outbound URL), Firebase (a fake that records every
//       operation), Telegram (records every message), sharp/image, the Mailchimp flow.
// Every key is a fake string. The real .env, firebase.js and telegram.js are never loaded.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const sf = require("./stubFetch"); // must come first: it stubs node-fetch
const { stubModule, stubPackage, ROOT } = require("./stubModules");
const { makeWritableDb } = require("./fakeDb");

// ---- environment (fake values only) ----
process.env.ALLOWED_CHAT_IDS = "111,222,333,444";
process.env.ADMIN_USER_IDS = "111";
process.env.SCRAPER_API_KEY = sf.FAKE_KEY;
process.env.SCRAPER_API_KEY_2 = sf.FAKE_KEY_2;
delete process.env.SCRAPER_API_KEY_3;
delete process.env.TELEGRAM_WEBHOOK_SECRET;
process.env.SITE_URL = "https://example.invalid";
process.env.SITE_API_SECRET = "fake-secret-not-real";

// ---- fake Firebase: botSettings is a real writable fake, every other collection is recorded ----
const app = {
  w: null,
  ops: [], // every non-read operation on any collection except the webhook's own dedup create
  gets: [], // "collection" for every get
  touched: [],
  userMode: null,
  failSettingsRead: false,
  seenUpdates: new Set(),
  onSettingsRead: null,
};
function resetApp({ settings, userMode = null, failRead = false } = {}) {
  app.w = makeWritableDb({ data: settings });
  app.ops = [];
  app.gets = [];
  app.touched = [];
  app.userMode = userMode;
  app.failSettingsRead = failRead;
  app.seenUpdates = new Set();
  app.onSettingsRead = null;
}
const db = {
  collection(name) {
    app.touched.push(name);
    if (name === "botSettings") {
      if (app.failSettingsRead) {
        return { doc: () => ({ get: () => { app.w.stats.reads += 1; return Promise.reject(new Error("UNAVAILABLE")); } }) };
      }
      const col = app.w.db.collection(name);
      return {
        doc(id) {
          const ref = col.doc(id);
          return {
            path: ref.path,
            get() { if (app.onSettingsRead) app.onSettingsRead(); return ref.get(); },
            set: (...a) => ref.set(...a),
          };
        },
      };
    }
    return {
      doc(id) {
        return {
          async get() {
            app.gets.push(name);
            if (name === "userModes" && app.userMode) return { exists: true, data: () => app.userMode };
            return { exists: false, data: () => undefined };
          },
          async set() { app.ops.push(`set:${name}`); },
          async update() { app.ops.push(`update:${name}`); },
          async delete() { app.ops.push(`delete:${name}`); },
          async create() {
            if (name === "processedUpdates") {
              if (app.seenUpdates.has(id)) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
              app.seenUpdates.add(id);
              return;
            }
            app.ops.push(`create:${name}`);
          },
        };
      },
      where() { return { limit() { return { get: async () => ({ empty: true, docs: [] }) }; } }; },
    };
  },
  batch() { return { delete() {}, commit: async () => { app.ops.push("batch"); } }; },
  runTransaction(fn) { return app.w.db.runTransaction(fn); }, // only botSettings uses transactions (the alert claim)
};

// ---- fake Telegram ----
const tg = [];
const telegramStub = {
  TG_API: "https://example.invalid",
  sendMessage: async (chatId, text, extra) => { tg.push({ m: "send", chatId, text, extra }); return { ok: true }; },
  answerCallbackQuery: async (...args) => { tg.push({ m: "answer", args }); },
  editMessageText: async (chatId, msgId, text, extra) => { tg.push({ m: "edit", chatId, msgId, text, extra }); return { ok: true }; },
  editMessageReplyMarkup: async () => ({ ok: true }),
  sendPhoto: async (chatId) => { tg.push({ m: "photo", chatId }); return { ok: true }; },
  sendPhotoBuffer: async (chatId) => { tg.push({ m: "photo", chatId }); return { ok: true }; },
  sendDocument: async (chatId) => { tg.push({ m: "document", chatId }); return { ok: true }; },
};
const mcCalls = [];
stubModule("routing/lib/firebase.js", { db, isFirebaseReady: true });
stubModule("routing/lib/telegram.js", telegramStub);
stubModule("routing/lib/env.js", {});
stubModule("routing/lib/image.js", {
  squareImage: async () => null,
  sendSquarePhoto: async (chatId) => { tg.push({ m: "photo", chatId }); return { ok: true }; },
});
stubModule("routing/lib/mailchimpFlow.js", {
  mailchimpErrorMessage: () => "mailchimp error",
  createMailchimpDraftFlow: async (chatId, opts) => { mcCalls.push({ chatId, opts }); },
});
const pending = [];
stubPackage("@vercel/functions", { waitUntil: (p) => { pending.push(Promise.resolve(p).catch(() => {})); return p; } });

// ---- count key-session creations and flush() calls (flows destructure these at load time) ----
const sk = require("../routing/lib/scraperKeys");
const counters = { sessions: 0, flushes: 0 };
const realCreate = sk.createKeySession;
sk.createKeySession = async (...a) => {
  counters.sessions += 1;
  const s = await realCreate(...a);
  const realFlush = s.flush;
  s.flush = async (...x) => { counters.flushes += 1; return realFlush(...x); };
  return s;
};

const handler = require("../api/webhook.js");
const pauseGate = require("../routing/lib/pauseGate");
const { NOTICE_TEXT } = pauseGate;

// ---- helpers ----
const NOW = Date.now();
const PAUSED_DOC = { paused: true, pausedAt: NOW - 60000 };
let nextUpdate = 5000;
let clock = { t: 1_000_000 };

function reset(opts) {
  resetApp(opts);
  tg.length = 0;
  mcCalls.length = 0;
  pending.length = 0;
  counters.sessions = 0;
  counters.flushes = 0;
  clock = { t: 1_000_000 };
  pauseGate.shared.clear();
  pauseGate.shared.setNow(() => clock.t);
  sf.reset(() => sf.makeResponse(200, sf.productHtml({ name: "Pause Test Product" })));
}
function mkRes() {
  const r = { code: null };
  r.status = (c) => { r.code = c; return r; };
  r.send = () => r;
  r.json = () => r;
  return r;
}
async function post(body) {
  const res = mkRes();
  await handler({ method: "POST", headers: {}, body }, res);
  assert.equal(res.code, 200);
  await Promise.all(pending.splice(0)); // let the waitUntil flows finish
}
const AMAZON = "https://www.amazon.com/dp/B012345678";
const AMAZON2 = "https://www.amazon.com/dp/B0ABCDEFGH";
const text = (t, { chat = 333, from = 333, update } = {}) => ({
  update_id: update || nextUpdate++,
  message: { text: t, chat: { id: chat, type: "private" }, from: { id: from } },
});
const press = (data, { chat = 333, from = 333, msg = 50 } = {}) => ({
  update_id: nextUpdate++,
  callback_query: { id: `cb${nextUpdate}`, data, from: { id: from }, message: { chat: { id: chat, type: "private" }, message_id: msg } },
});
const modes = {
  standard: { mode: "linkedin", fields: { linkedin: ["name", "price"] } },
  mail: { mode: "mail", fields: { mail: ["name", "price"] } },
  website: { mode: "website", fields: { website: ["name", "price"] } },
};
const FLOWS = {
  standard: { userMode: modes.standard, message: () => `${AMAZON} $5 100 units`, ack: /Scraping 1 product/ },
  mail: { userMode: modes.mail, message: () => `${AMAZON} $5 100 units`, ack: /Scraping 1 product/ },
  website: { userMode: modes.website, message: () => `${AMAZON} $5 100 units`, ack: /Scraping 1 product/ },
  inventory: { userMode: modes.standard, message: () => `Retail value $1,000 Asking price $500\n${AMAZON}\n${AMAZON2}`, ack: /Processing 2 product/ },
};
const sends = (chat) => tg.filter((c) => c.m === "send" && (chat === undefined || String(c.chatId) === String(chat)));
const writesOnAnyCollection = () => app.ops.filter((o) => !o.startsWith("get:"));
const settingsWrites = () => app.w.stats.writes + app.w.stats.transactions;

// ---------------------------------------------------------------------------------------
// Each of the four flows while paused
// ---------------------------------------------------------------------------------------

for (const [name, flow] of Object.entries(FLOWS)) {
  test(`[${name}] PAUSED: zero fetch calls, zero Firestore writes, ONE settings read, one plain notice, no 'Scraping...' message, flush() runs`, async () => {
    reset({ settings: PAUSED_DOC, userMode: flow.userMode });
    await post(text(flow.message()));

    assert.deepEqual(sf.calls, [], "no ScraperAPI, UPCItemDB or direct fetch at all");
    assert.equal(app.w.stats.reads, 1, "exactly one botSettings read (the flow's key session)");
    assert.equal(settingsWrites(), 0, "nothing written to botSettings: no usage, no marks, no alert claim");
    assert.deepEqual(writesOnAnyCollection(), [], "no write to any other collection (no mailPending, no sitePending)");
    assert.ok(!app.touched.some((c) => ["mailPending", "sitePending"].includes(c)), "pending collections are never touched");
    const msgs = sends(333);
    assert.equal(msgs.length, 1, JSON.stringify(msgs.map((m) => m.text)));
    assert.equal(msgs[0].text, NOTICE_TEXT);
    assert.equal(msgs[0].extra, undefined, "plain text: no parse_mode, no options");
    assert.ok(!tg.some((c) => c.m === "photo" || c.m === "document"));
    assert.ok(!sends().some((m) => /Scraping|Processing/.test(m.text)), "the acknowledgement is not sent while paused");
    assert.equal(counters.sessions, 1, "one session per flow");
    assert.equal(counters.flushes, 1, "flush() still runs in the finally block");
  });

  test(`[${name}] PAUSED: the notice is throttled to one per chat per 60 s (clock injected)`, async () => {
    reset({ settings: PAUSED_DOC, userMode: flow.userMode });
    await post(text(flow.message()));
    assert.equal(sends(333).length, 1);

    tg.length = 0;
    clock.t += 30_000;
    await post(text(flow.message()));
    assert.equal(sends(333).length, 0, "second message inside 60 s: no notice");

    clock.t += 29_999; // 59 999 ms after the first notice
    await post(text(flow.message()));
    assert.equal(sends(333).length, 0, "still inside the window");

    clock.t += 1; // 60 000 ms
    await post(text(flow.message()));
    assert.equal(sends(333).length, 1, "after 60 s the chat is told again");
    assert.equal(sends(333)[0].text, NOTICE_TEXT);

    assert.deepEqual(sf.calls, [], "silent messages still scrape nothing");
    assert.equal(counters.sessions, 4, "every message still runs its flow once");
    assert.equal(counters.flushes, 4, "and every flow still flushes");
    assert.equal(app.w.stats.reads, 4, "one settings read per flow, nothing more");
    assert.deepEqual(writesOnAnyCollection(), []);
  });

  test(`[${name}] PAUSED: the throttle is per chat (a second chat is told at once)`, async () => {
    reset({ settings: PAUSED_DOC, userMode: flow.userMode });
    await post(text(flow.message(), { chat: 333, from: 333 }));
    await post(text(flow.message(), { chat: 444, from: 444 }));
    assert.equal(sends(333).length, 1);
    assert.equal(sends(444).length, 1);
  });

  test(`[${name}] NOT paused (control): the same message scrapes, sends the acknowledgement, and no paused notice`, async () => {
    reset({ settings: { paused: false, pausedAt: null }, userMode: flow.userMode });
    await post(text(flow.message()));
    assert.ok(sf.calls.length > 0, "the flow fetched");
    assert.ok(sends(333).some((m) => flow.ack.test(m.text)), "acknowledgement sent: " + JSON.stringify(sends(333).map((m) => m.text)));
    assert.ok(!sends().some((m) => m.text === NOTICE_TEXT));
    assert.equal(counters.sessions, 1);
    assert.equal(counters.flushes, 1);
  });

  test(`[${name}] settings read FAILS: fail OPEN (not paused): the flow runs normally`, async () => {
    reset({ settings: PAUSED_DOC, userMode: flow.userMode, failRead: true });
    const { logs } = await sf.captureConsole(() => post(text(flow.message())));
    assert.ok(sf.calls.length > 0, "scraped although the stored document says paused: the read failed");
    assert.ok(sends(333).some((m) => flow.ack.test(m.text)));
    assert.ok(!sends().some((m) => m.text === NOTICE_TEXT));
    assert.ok(logs.some((l) => /Could not read settings, using defaults/.test(l)), "the failure is logged");
    assert.equal(counters.flushes, 1);
  });

  test(`[${name}] a flow that already started is NOT interrupted when the bot is paused meanwhile`, async () => {
    reset({ settings: { paused: false, pausedAt: null }, userMode: flow.userMode });
    sf.reset((url) => {
      // the admin presses Pause while this flow is scraping
      app.w.db.collection("botSettings").doc("global").set({ paused: true, pausedAt: NOW }, { merge: true });
      return sf.makeResponse(200, sf.productHtml({ name: "Pause Test Product" }));
    });
    await post(text(flow.message()));
    assert.ok(sf.calls.length > 0);
    assert.ok(sends(333).some((m) => flow.ack.test(m.text)), "acknowledged before the pause");
    assert.ok(!sends().some((m) => m.text === NOTICE_TEXT), "no paused notice for the running flow");
    assert.equal(app.w.doc().paused, true);
    // ...but the NEXT message is paused
    tg.length = 0;
    sf.calls.length = 0;
    await post(text(flow.message()));
    assert.deepEqual(sf.calls, []);
    assert.equal(sends(333)[0].text, NOTICE_TEXT);
  });
}

test("admins' own scraping is paused too (Q5): the admin's chat gets the notice, not a scrape", async () => {
  reset({ settings: PAUSED_DOC, userMode: modes.standard });
  await post(text(`${AMAZON} $5 100 units`, { chat: 111, from: 111 }));
  assert.deepEqual(sf.calls, []);
  assert.equal(sends(111)[0].text, NOTICE_TEXT);
});

test("paused flow: no flow-start critical alert even when every key is marked exhausted; not paused: the alert is sent", async () => {
  const marks = { keys: { "1": { exhaustedAt: Date.now() - 3600000, lastError: "403" }, "2": { exhaustedAt: Date.now() - 3600000, lastError: "401" } } };
  const saved = process.env.ADMIN_USER_IDS;
  process.env.ADMIN_USER_IDS = "111"; // the alert would go to chat 111
  try {
    reset({ settings: { ...marks, paused: true, pausedAt: NOW }, userMode: modes.standard });
    await post(text(`${AMAZON} $5 100 units`, { chat: 333, from: 333 }));
    assert.equal(sends(111).length, 0, "no alert message to the admin");
    assert.equal(app.w.stats.transactions, 0, "and no alert-claim transaction");
    assert.equal(settingsWrites(), 0);
    assert.deepEqual(sf.calls, []);

    reset({ settings: { ...marks, paused: false }, userMode: modes.standard });
    await post(text(`${AMAZON} $5 100 units`, { chat: 333, from: 333 }));
    assert.ok(sends(111).some((m) => m.text.startsWith("🚨 All ScraperAPI keys are exhausted")), "control: the same state alerts when not paused");
    assert.equal(app.w.stats.transactions, 1);
  } finally {
    process.env.ADMIN_USER_IDS = saved;
  }
});

// ---------------------------------------------------------------------------------------
// NOT gated while paused
// ---------------------------------------------------------------------------------------

test("NOT gated: /start still opens the mode keyboard, with no settings read", async () => {
  reset({ settings: PAUSED_DOC });
  await post(text("/start"));
  assert.equal(sends(333)[0].text, "Please select a mode:");
  assert.equal(app.w.stats.reads, 0);
  assert.ok(!sends().some((m) => m.text === NOTICE_TEXT));
});

test("NOT gated: /settings works for an admin while paused (shows the banner, one read) and refuses a non-admin as before", async () => {
  reset({ settings: PAUSED_DOC });
  await post(text("/settings", { chat: 111, from: 111 }));
  assert.ok(sends(111)[0].text.startsWith("⏸️ BOT IS PAUSED since "));
  assert.equal(app.w.stats.reads, 1);
  assert.ok(!sends().some((m) => m.text === NOTICE_TEXT));
  tg.length = 0;
  await post(text("/settings", { chat: 333, from: 333 }));
  assert.ok(sends(333)[0].text.includes("admins only"));
});

test("NOT gated: a user with no saved mode still gets 'Please use /start' (not the paused notice)", async () => {
  reset({ settings: PAUSED_DOC });
  await post(text("hello"));
  assert.equal(sends(333)[0].text, "Please use /start to select a mode first.");
  assert.equal(app.w.stats.reads, 0, "no settings read: the message never reached a flow");
});

test("NOT gated: 'No product URLs' reply is unchanged while paused", async () => {
  reset({ settings: PAUSED_DOC, userMode: modes.standard });
  await post(text("just words, no links"));
  assert.ok(sends(333)[0].text.startsWith("No product URLs found"));
  assert.equal(app.w.stats.reads, 0);
});

test("NOT gated: mc_confirm, mc_cancel, site_confirm, site_cancel (and mode buttons) work while paused, with NO settings read and no fetch", async () => {
  reset({ settings: PAUSED_DOC });
  for (const data of ["mc_confirm:abc", "mc_cancel:abc", "site_confirm", "site_cancel", "site_retry", "change_mode", "mail"]) {
    await post(press(data));
  }
  assert.equal(mcCalls.length, 1, "mc_confirm reached the Mailchimp flow");
  assert.equal(mcCalls[0].opts.previewId, "abc");
  assert.equal(app.w.stats.reads, 0, "no botSettings read for any button");
  assert.deepEqual(sf.calls, [], "no fetch");
  assert.ok(!sends().some((m) => m.text === NOTICE_TEXT), "no paused notice for buttons");
  assert.ok(sends(333).some((m) => /cancelled|Session expired|not configured|already|No category|Publishing/i.test(m.text)), "the website buttons ran their normal code");
  assert.equal(counters.sessions, 0, "none of these create a key session");
});

test("NOT gated: the Cancel buttons still clear their pending data (mc_cancel, site_cancel) while paused", async () => {
  reset({ settings: PAUSED_DOC });
  await post(press("mc_cancel:zzz"));
  await post(press("site_cancel"));
  assert.ok(app.ops.includes("delete:sitePending"), app.ops.join());
  assert.ok(sends(333).some((m) => /Website publishing cancelled/.test(m.text)));
});

// ---------------------------------------------------------------------------------------
// Static proof: the gate's position in all four flows, and no extra reads
// ---------------------------------------------------------------------------------------

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
function body(src, header) {
  const start = src.indexOf(header);
  assert.ok(start >= 0, `missing: ${header}`);
  const rest = src.slice(start + header.length);
  const next = rest.search(/\r?\n(async function |function |module\.exports)/);
  return src.slice(start, start + header.length + (next < 0 ? rest.length : next));
}
const FLOW_SOURCES = [
  ["api/webhook.js", "async function standardProductFlow(", "Scraping"],
  ["api/webhook.js", "async function mailPreviewFlow(", "Scraping"],
  ["routing/lib/website.js", "async function websitePreviewFlow(", "Scraping"],
  ["routing/lib/inventory.js", "async function handleInventoryMessage(", "Processing"],
];

for (const [file, header, ackWord] of FLOW_SOURCES) {
  const name = `${file} ${header.replace("async function ", "").replace("(", "")}`;
  test(`static order in ${name}: session ready, THEN the pause gate, THEN the acknowledgement, THEN any scraping`, () => {
    const b = body(read(file), header);
    const at = (needle, from = 0) => b.indexOf(needle, from);
    const ready = at("await keySessionPromise");
    const gate = at("keySession.paused");
    const notice = at("pausedNotice(chatId, sendMessage)");
    const ret = at("return;", notice);
    const ack = b.search(new RegExp(`sendMessage\\([^)]*${ackWord}`));
    const scrape = at("scrapeProduct(");
    for (const [label, i] of Object.entries({ ready, gate, notice, ret, ack, scrape })) assert.ok(i >= 0, `${label} not found in ${name}`);
    assert.ok(ready < gate && gate < notice && notice < ret && ret < ack && ack < scrape, `order broken in ${name}: ${JSON.stringify({ ready, gate, notice, ret, ack, scrape })}`);
    assert.equal((b.match(/keySession\.paused/g) || []).length, 1, "exactly one gate per flow");
    // the flush still happens, in a finally, after the gate
    assert.ok(at("flushKeySession(keySessionPromise)") > ret, "flush stays in the finally block");
    assert.ok(/finally\s*\{[^}]*flushKeySession\(keySessionPromise\)/.test(b));
  });

  test(`static: ${name} adds NO settings read of its own (the gate uses the session snapshot)`, () => {
    const b = body(read(file), header);
    assert.ok(!/getSettings|getSettingsStrict|botSettings|readSettings/.test(b), "no direct settings access in the flow");
    assert.equal((b.match(/createKeySession\(\)/g) || []).length, 1, "still exactly one session per flow");
  });
}

test("static: the gate is not in mc_confirm, site_confirm or the cancel handlers, nor in callbacks.js", () => {
  for (const rel of ["routing/lib/callbacks.js", "routing/lib/mailchimpFlow.js"]) {
    assert.ok(!/paused|pausedNotice|pauseGate/i.test(read(rel)), `${rel} must not mention the pause`);
  }
  const web = read("routing/lib/website.js");
  assert.equal((web.match(/pausedNotice\(/g) || []).length, 1, "website.js gates only websitePreviewFlow");
  assert.equal((web.match(/keySession\.paused/g) || []).length, 1);
  const handleSite = body(web, "async function handleSiteCallback(");
  assert.ok(!/paused/i.test(handleSite));
});

test("static: the pause gate lives only in the four flows (no other module checks session.paused)", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith(".js") && /\.paused\b/.test(read(rel)) && !["api/webhook.js", "routing/lib/website.js", "routing/lib/inventory.js", "routing/lib/scraperKeys.js", "routing/lib/settingsMenu.js", "routing/lib/settingsStore.js"].includes(rel)) {
        offenders.push(rel);
      }
    }
  };
  walk("routing");
  walk("api");
  assert.deepEqual(offenders, []);
});

test("scraper.js is untouched by Step 7 (it never looks at 'paused')", () => {
  assert.ok(!/paused/i.test(read("routing/lib/scraper.js")));
});
