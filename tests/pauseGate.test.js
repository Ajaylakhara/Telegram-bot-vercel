"use strict";
// STEP 7: the in-memory "paused" notice throttle (routing/lib/pauseGate.js).
// No Firestore, no Telegram: the module has no dependencies at all.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { createPauseGate, pausedNotice, shared, NOTICE_TEXT, WINDOW_MS, MAX_CHATS } = require("../routing/lib/pauseGate");

function clockedGate(o = {}) {
  const clock = { t: 1_000_000 };
  const gate = createPauseGate({ now: () => clock.t, ...o });
  return { gate, clock };
}

test("constants: 60 s window, the exact plain-text notice", () => {
  assert.equal(WINDOW_MS, 60000);
  assert.equal(NOTICE_TEXT, "⏸️ The bot is paused by an admin. Please try again later.");
  assert.ok(MAX_CHATS > 0);
});

test("one notice per chat per 60 s: the second message inside the window is silent, after 60 s it is answered again", () => {
  const { gate, clock } = clockedGate();
  assert.equal(gate.shouldNotify(333), true);
  clock.t += 1;
  assert.equal(gate.shouldNotify(333), false);
  clock.t += 30_000;
  assert.equal(gate.shouldNotify(333), false);
  clock.t += 29_998; // 59 999 ms after the first notice
  assert.equal(gate.shouldNotify(333), false);
  clock.t += 1; // exactly 60 000 ms
  assert.equal(gate.shouldNotify(333), true);
  clock.t += 59_999;
  assert.equal(gate.shouldNotify(333), false, "the window restarts at the notice that was sent");
});

test("chats are independent, and string and number ids are the same chat", () => {
  const { gate } = clockedGate();
  assert.equal(gate.shouldNotify(1), true);
  assert.equal(gate.shouldNotify(2), true);
  assert.equal(gate.shouldNotify("1"), false);
  assert.equal(gate.shouldNotify(-100123), true);
  assert.equal(gate.shouldNotify("-100123"), false);
});

test("memory is capped: the oldest chats are forgotten first", () => {
  const { gate } = clockedGate({ maxChats: 3 });
  for (const id of [1, 2, 3, 4]) gate.shouldNotify(id);
  assert.equal(gate.size(), 3);
  assert.equal(gate.shouldNotify(1), true, "chat 1 was evicted, so it is notified again");
  assert.equal(gate.shouldNotify(4), false, "recent chats stay throttled");
});

test("clear() and setNow() work (used by tests)", () => {
  const { gate } = clockedGate();
  gate.shouldNotify(7);
  gate.clear();
  assert.equal(gate.size(), 0);
  assert.equal(gate.shouldNotify(7), true);
  let t = 5;
  gate.setNow(() => t);
  gate.clear();
  assert.equal(gate.shouldNotify(7), true);
  t += 59_999;
  assert.equal(gate.shouldNotify(7), false);
  t += 1;
  assert.equal(gate.shouldNotify(7), true);
  gate.setNow(null); // falls back to Date.now
  assert.equal(typeof gate.shouldNotify(8), "boolean");
});

test("pausedNotice sends the plain-text notice once per window and returns whether it sent", async () => {
  const { gate, clock } = clockedGate();
  const sent = [];
  const send = async (chat, text, extra) => { sent.push({ chat, text, extra }); return { ok: true }; };
  assert.equal(await pausedNotice(333, send, gate), true);
  assert.equal(await pausedNotice(333, send, gate), false);
  clock.t += 60_000;
  assert.equal(await pausedNotice(333, send, gate), true);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], { chat: 333, text: NOTICE_TEXT, extra: undefined }, "plain text: no options at all, so no parse_mode");
});

test("a notice that fails to send does not use up the window (Telegram answered ok:false, or threw)", async () => {
  const { gate } = clockedGate();
  assert.equal(await pausedNotice(1, async () => ({ ok: false, description: "blocked" }), gate), false);
  const sent = [];
  assert.equal(await pausedNotice(1, async (c, t) => { sent.push(t); return { ok: true }; }, gate), true, "the next message tries again");
  const { gate: g2 } = clockedGate();
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await pausedNotice(2, async () => { throw new Error("offline"); }, g2), false);
  } finally {
    console.warn = warn;
  }
  assert.equal(await pausedNotice(2, async () => ({ ok: true }), g2), true);
});

test("the shared gate (used by the flows) can be driven by a test clock", async () => {
  shared.clear();
  let t = 10;
  shared.setNow(() => t);
  const sent = [];
  const send = async (c, text) => { sent.push(c); return { ok: true }; };
  try {
    await pausedNotice(555, send);
    await pausedNotice(555, send);
    t += 60_000;
    await pausedNotice(555, send);
    assert.deepEqual(sent, [555, 555]);
  } finally {
    shared.setNow(null);
    shared.clear();
  }
});

test("pauseGate.js has no dependencies: no Firestore, no Telegram, no network", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "routing/lib/pauseGate.js"), "utf8").replace(/\/\/.*$/gm, "");
  assert.ok(!/require\(/.test(src), "no require() at all");
  assert.ok(!/firebase|firestore|collection\(|\.doc\(|runTransaction|botSettings|fetch|http/i.test(src), "no database or network call (the only .set() is the in-memory Map)");
});
