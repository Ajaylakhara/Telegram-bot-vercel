"use strict";
// The "paused" notice, throttled per chat.
//
// While the bot is paused (an admin pressed "Pause bot"), a scrape flow sends ONE short notice
// per chat per 60 seconds and ignores the other messages in that window silently.
//
// The throttle lives in this process's memory. It costs no Firestore read or write, and it is
// BEST EFFORT: Vercel runs several instances and recycles them, each with its own map, so a chat
// can occasionally see another notice (never more than one per instance per window). A cold
// start forgets everything.

const NOTICE_TEXT = "⏸️ The bot is paused by an admin. Please try again later.";
const WINDOW_MS = 60 * 1000;
const MAX_CHATS = 500; // memory cap: the oldest entries are dropped first

/**
 * @param {object}   [o]
 * @param {function} [o.now]       () => ms, injectable for tests
 * @param {number}   [o.windowMs]
 * @param {number}   [o.maxChats]
 */
function createPauseGate(o = {}) {
  let now = typeof o.now === "function" ? o.now : Date.now;
  const windowMs = typeof o.windowMs === "number" ? o.windowMs : WINDOW_MS;
  const maxChats = typeof o.maxChats === "number" ? o.maxChats : MAX_CHATS;
  const lastNotice = new Map(); // chatId -> ms of the last notice; insertion order = oldest first

  return {
    /** True when this chat may get a notice now (and records it); false inside the window. */
    shouldNotify(chatId) {
      const key = String(chatId);
      const t = now();
      const prev = lastNotice.get(key);
      if (prev !== undefined && t - prev < windowMs) return false;
      lastNotice.delete(key);
      lastNotice.set(key, t);
      while (lastNotice.size > maxChats) lastNotice.delete(lastNotice.keys().next().value);
      return true;
    },
    /** Forgets a chat, so a notice that failed to send can be tried again by the next message. */
    forget(chatId) {
      lastNotice.delete(String(chatId));
    },
    clear() {
      lastNotice.clear();
    },
    size: () => lastNotice.size,
    setNow(fn) {
      now = typeof fn === "function" ? fn : Date.now;
    },
  };
}

const shared = createPauseGate(); // the one used by the flows

/**
 * Sends the paused notice to `chatId` unless one went out in the last 60 s. Plain text, never
 * throws. `send` is the Telegram sendMessage (chatId, text) => Promise.
 * @returns {Promise<boolean>} true when a notice was sent
 */
async function pausedNotice(chatId, send, gate = shared) {
  try {
    if (!gate.shouldNotify(chatId)) return false;
    const res = await send(chatId, NOTICE_TEXT);
    if (res && res.ok === false) {
      gate.forget(chatId);
      return false;
    }
    return true;
  } catch (e) {
    gate.forget(chatId);
    console.warn(`[pause] Could not send the paused notice: ${e && e.message}`);
    return false;
  }
}

module.exports = { NOTICE_TEXT, WINDOW_MS, MAX_CHATS, createPauseGate, pausedNotice, shared };
