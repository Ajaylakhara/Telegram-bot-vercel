"use strict";
// Admin list + alert delivery.
//
// ADMIN_USER_IDS is a comma-separated list of NUMERIC Telegram user ids. Empty or unset
// means NO admins (fail closed). Nothing here knows about API keys: callers pass text
// that already contains only masked keys.

/** Numeric user ids from the env var, trimmed and de-duplicated; junk entries are dropped. */
function parseAdminIds(env = process.env) {
  const raw = String((env && env.ADMIN_USER_IDS) || "");
  const ids = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (/^\d{1,15}$/.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** True only for an exact numeric match with a configured admin. Fails closed. */
function isAdmin(userId, env = process.env) {
  if (typeof userId !== "number" && typeof userId !== "string") return false;
  const id = String(userId).trim();
  if (!/^\d{1,15}$/.test(id)) return false;
  return parseAdminIds(env).includes(id);
}

// Loaded lazily: telegram.js reads BOT_TOKEN (and .env) when it is first required.
function defaultSend(chatId, text) {
  return require("./telegram").sendMessage(chatId, text);
}

/**
 * Sends `text` to each admin's private chat. A failure (for example an admin who never
 * started the bot) is logged and ignored. Returns how many deliveries succeeded.
 * @param {string}   text
 * @param {object}   [o]
 * @param {string[]} [o.adminIds]  defaults to ADMIN_USER_IDS
 * @param {function} [o.send]      (chatId, text) => Promise, defaults to Telegram sendMessage
 */
async function sendToAdmins(text, o = {}) {
  const ids = o.adminIds || parseAdminIds();
  const send = o.send || defaultSend;
  let delivered = 0;
  await Promise.all(
    ids.map(async (id) => {
      const who = `admin …${String(id).slice(-4)}`;
      try {
        const res = await send(id, text);
        if (res && res.ok === false) console.warn(`[alerts] Could not message ${who}: ${res.description || "unknown error"}`);
        else delivered += 1;
      } catch (e) {
        console.warn(`[alerts] Could not message ${who}: ${e && e.message}`);
      }
    })
  );
  return delivered;
}

module.exports = { parseAdminIds, isAdmin, sendToAdmins };
