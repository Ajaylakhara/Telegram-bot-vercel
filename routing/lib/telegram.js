require("./env");
const fetch = require("node-fetch");

const BOT_TOKEN = process.env.BOT_TOKEN;
const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const REQUEST_TIMEOUT_MS = 8000;

function telegramFetch(method, options) {
  return fetch(`${TG_API}/${method}`, {
    ...options,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/** Send a plain text message. `extra` can include reply_markup, parse_mode, etc. */
async function sendMessage(chatId, text, extra = {}) {
  try {
    const res = await telegramFetch("sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, ...extra }),
    });
    return await res.json();
  } catch (e) {
    console.error("sendMessage error:", e.message);
    return { ok: false, description: e.message };
  }
}

/** Send a photo. Pass no `caption` to send the photo with no caption at all. `extra` can include parse_mode, etc. */
async function sendPhoto(chatId, photo, caption, extra = {}) {
  const payload = { chat_id: chatId, photo, ...extra };
  if (caption !== undefined) payload.caption = caption;
  try {
    const res = await telegramFetch("sendPhoto", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await res.json();
  } catch (e) {
    console.log(`[send] sendPhoto error: ${e.message}`);
    return { ok: false, description: e.message };
  }
}

/**
 * Send a photo from raw bytes (multipart upload). Used for the processed
 * 500x500 white-background product images. `extra` can include parse_mode, etc.
 */
async function sendPhotoBuffer(chatId, buffer, caption, extra = {}) {
  const FormData = require("form-data");
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("photo", buffer, { filename: "product.jpg", contentType: "image/jpeg" });
  if (caption !== undefined && caption !== "") form.append("caption", caption);
  for (const [k, v] of Object.entries(extra)) {
    form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  try {
    const res = await telegramFetch("sendPhoto", {
      method: "POST",
      body: form,
      headers: form.getHeaders(),
    });
    return await res.json();
  } catch (e) {
    console.log(`[send] sendPhotoBuffer error: ${e.message}`);
    return { ok: false, description: e.message };
  }
}

/** Send a file (e.g. the inventory .xlsx) as a Telegram document. */
async function sendDocument(chatId, buffer, filename, contentType) {
  const FormData = require("form-data");
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("document", buffer, { filename, contentType });
  try {
    const res = await telegramFetch("sendDocument", {
      method: "POST",
      body: form,
      headers: form.getHeaders(),
    });
    return await res.json();
  } catch (e) {
    console.error("[telegram] sendDocument error:", e);
    return { ok: false, description: e.message };
  }
}

/**
 * Answers a callback query (Telegram accepts ONE answer per query).
 * answerCallbackQuery(id)              -> just stops the button spinner (all older calls)
 * answerCallbackQuery(id, "text")      -> small toast at the top of the chat
 * answerCallbackQuery(id, "text", true)-> modal alert the user must dismiss
 * `text` is sent as plain text (no parse_mode exists for this method); Telegram caps it at 200 chars.
 */
async function answerCallbackQuery(callbackQueryId, text, showAlert = false) {
  const payload = { callback_query_id: callbackQueryId };
  if (typeof text === "string" && text) {
    payload.text = text.slice(0, 200);
    if (showAlert === true) payload.show_alert = true;
  }
  try {
    await telegramFetch("answerCallbackQuery", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    console.error("answerCallbackQuery error:", e);
  }
}

/** Logs a failed Telegram reply (ignores the harmless "message is not modified"). */
async function logTelegramFailure(method, res) {
  try {
    const json = await res.json();
    if (json && json.ok === false && !/not modified/i.test(json.description || "")) {
      console.error(`[telegram] ${method} failed: ${json.description}`);
    }
    return json;
  } catch (_) {
    return { ok: false, description: "invalid response" };
  }
}

async function editMessageText(chatId, messageId, text, extra = {}) {
  try {
    const res = await telegramFetch("editMessageText", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId, text, ...extra }),
    });
    return await logTelegramFailure("editMessageText", res);
  } catch (e) {
    console.error("editMessageText error:", e);
    return { ok: false, description: e.message };
  }
}

async function editMessageReplyMarkup(chatId, messageId, replyMarkup) {
  try {
    const res = await telegramFetch("editMessageReplyMarkup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: replyMarkup }),
    });
    return await logTelegramFailure("editMessageReplyMarkup", res);
  } catch (e) {
    console.error("editMessageReplyMarkup error:", e);
    return { ok: false, description: e.message };
  }
}

module.exports = {
  TG_API,
  sendMessage,
  sendPhoto,
  sendPhotoBuffer,
  sendDocument,
  answerCallbackQuery,
  editMessageText,
  editMessageReplyMarkup,
};
