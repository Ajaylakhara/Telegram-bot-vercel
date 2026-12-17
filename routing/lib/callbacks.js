const { db, isFirebaseReady } = require("./firebase");
const {
  answerCallbackQuery,
  editMessageText,
  editMessageReplyMarkup,
  sendMessage,
} = require("./telegram");
const { MODE_FIELDS, FIELD_LABELS, buildFieldKeyboard } = require("./format");
const { createMailchimpDraftFlow } = require("./mailchimpFlow");
const { handleSiteCallback } = require("./website");
const { handleSettingsCallback } = require("./settingsMenu");
const { waitUntil } = require("@vercel/functions");

const MODE_SELECT_KEYBOARD = {
  inline_keyboard: [[
    { text: "📧 Mail", callback_data: "mail" },
    { text: "💼 LinkedIn", callback_data: "linkedin" },
    { text: "🌐 Website", callback_data: "website" },
  ]],
};

/**
 * Handles every callback_query from the inline keyboards: mode selection,
 * field toggles, select-all/none, change-mode, and the final "Done".
 * Returns true once handled (caller should just respond 200 OK after).
 */
async function handleCallbackQuery(body) {
  const cq = body.callback_query;
  const chatId = cq.message?.chat?.id;
  const msgId = cq.message?.message_id;
  const data = cq.data; // e.g. "mail", "field:upc", "change_mode", "fields_done", "toggle_all"

  // /settings buttons ("st:..."). Handled FIRST: Telegram allows one answer per callback and
  // the settings menu answers with its own text (or alert), so the generic answer below must
  // not run for these. The admin check on cq.from.id happens inside, on every press.
  if (typeof data === "string" && data.startsWith("st:")) {
    await handleSettingsCallback(cq);
    return;
  }

  await answerCallbackQuery(cq.id);
  if (!chatId || typeof data !== "string") return;

  const userRef = db.collection("userModes").doc(String(chatId));

  // ── "↩️ Change Mode" ──
  if (data === "change_mode") {
    await editMessageText(chatId, msgId, "Please select a mode:", {
      reply_markup: MODE_SELECT_KEYBOARD,
    });
    return;
  }

  // ── Mode selected (mail / linkedin / website) ──
  if (data === "mail" || data === "linkedin" || data === "website") {
    const mode = data;
    const doc = await userRef.get();
    const saved = doc.exists ? (doc.data().fields || {})[mode] : null;
    // An empty saved list is not a usable selection: start from the mode's defaults.
    const defaultFields = Array.isArray(saved) && saved.length > 0 ? saved : MODE_FIELDS[mode];

    await userRef.set(
      { pendingMode: mode, pendingFields: { [mode]: defaultFields } },
      { merge: true }
    );

    await editMessageText(
      chatId,
      msgId,
      `Choose which fields to include for *${mode.charAt(0).toUpperCase() + mode.slice(1)}* mode:`,
      { parse_mode: "Markdown", reply_markup: buildFieldKeyboard(mode, defaultFields) }
    );
    return;
  }

  // ── "☑️ All" / "⬜ None" ──
  if (data === "toggle_all") {
    const doc = await userRef.get();
    if (!doc.exists) return;

    const docData = doc.data();
    const pendingMode = docData.pendingMode;
    if (!pendingMode) return;

    const pendingFields = docData.pendingFields || {};
    const current = pendingFields[pendingMode] || MODE_FIELDS[pendingMode];
    const allFields = MODE_FIELDS[pendingMode] || [];

    const allSelected = allFields.every((f) => new Set(current).has(f));
    const next = allSelected ? [] : [...allFields];

    await userRef.set({ pendingFields: { ...pendingFields, [pendingMode]: next } }, { merge: true });
    await editMessageReplyMarkup(chatId, msgId, buildFieldKeyboard(pendingMode, next));
    return;
  }

  // ── Field toggle (field:<key>) ──
  if (data.startsWith("field:")) {
    const fieldKey = data.slice(6);
    const doc = await userRef.get();
    if (!doc.exists) return;

    const docData = doc.data();
    const pendingMode = docData.pendingMode;
    if (!pendingMode) return;

    const pendingFields = docData.pendingFields || {};
    let current = pendingFields[pendingMode] || MODE_FIELDS[pendingMode];

    const set = new Set(current);
    if (set.has(fieldKey)) set.delete(fieldKey);
    else set.add(fieldKey);
    current = (MODE_FIELDS[pendingMode] || []).filter((f) => set.has(f));

    await userRef.set({ pendingFields: { ...pendingFields, [pendingMode]: current } }, { merge: true });
    await editMessageReplyMarkup(chatId, msgId, buildFieldKeyboard(pendingMode, current));
    return;
  }

  // ── "✔️ Done" ──
  if (data === "fields_done") {
    const doc = await userRef.get();
    if (!doc.exists) return;

    const docData = doc.data();
    const pendingMode = docData.pendingMode;
    // Nothing pending = already saved (double-click on Done, or an old keyboard).
    if (!pendingMode || !MODE_FIELDS[pendingMode]) return;

    const pendingFields = docData.pendingFields || {};
    const confirmedFields = pendingFields[pendingMode] || MODE_FIELDS[pendingMode];

    if (confirmedFields.length === 0) {
      await sendMessage(chatId, "⚠️ Please select at least one field before pressing Done.");
      return;
    }

    const existingFields = docData.fields || {};
    await userRef.set(
      {
        mode: pendingMode,
        fields: { ...existingFields, [pendingMode]: confirmedFields },
        pendingMode: null,
        pendingFields: {},
      },
      { merge: true }
    );

    const modeLabel = pendingMode === "mail" ? "Mail" : pendingMode === "website" ? "Website" : "LinkedIn";
    const fieldLabels = confirmedFields.filter((f) => f !== "image").map((f) => FIELD_LABELS[f]).join(", ");
    const imageNote = confirmedFields.includes("image") ? " + Image" : "";

    await editMessageText(
      chatId,
      msgId,
      `✅ ${modeLabel} mode set — showing: ${fieldLabels}${imageNote}\n\nNow send your product data.`
    );
    return;
  }
  // ── "✅ Create Mailchimp Draft" ──
  // callback_data is "mc_confirm:<previewId>" (older previews: plain "mc_confirm").
  if (data === "mc_confirm" || data.startsWith("mc_confirm:")) {
    const previewId = data.split(":")[1] || null;
    // Several drafts can take a while: run in the background (like the website flow).
    // The flow removes the buttons itself once nothing is left to create, so a
    // failed or partial attempt can be retried by pressing the button again.
    waitUntil(
      createMailchimpDraftFlow(chatId, { previewId, msgId }).catch((e) =>
        console.error("[mc_confirm] error:", e.message)
      )
    );
    return;
  }

  // ── "❌ Cancel" (Mailchimp) ──
  if (data === "mc_cancel" || data.startsWith("mc_cancel:")) {
    const previewId = data.split(":")[1] || null;
    // Remove buttons from this preview message
    await editMessageReplyMarkup(chatId, msgId, { inline_keyboard: [] }).catch(() => {});

    const pendingRef = db.collection("mailPending").doc(String(chatId));
    const snap = await pendingRef.get().catch(() => null);
    const current = snap && snap.exists ? snap.data() : null;
    if (previewId && current && current.previewId && current.previewId !== previewId) {
      // An old preview: a newer one owns the pending data, so leave it alone.
      await sendMessage(chatId, "\u26A0\uFE0F That preview was already replaced by a newer one. Nothing was cancelled.");
      return;
    }
    await pendingRef.delete().catch(() => {});
    await sendMessage(chatId, "\u274C Mailchimp draft creation cancelled.");
    return;
  }

  // ── Website flow: site_cat / site_back / site_page / site_change /
  //                  site_confirm / site_confirm_blocked / site_retry /
  //                  site_cancel / site_same_for_all ──
  if (
    data === "site_cancel" ||
    data === "site_change" ||
    data === "site_confirm" ||
    data === "site_confirm_blocked" ||
    data === "site_retry" ||
    data === "site_same_for_all" ||
    data.startsWith("site_cat:") ||
    data.startsWith("site_back:") ||
    data.startsWith("site_page:")
  ) {
    // site_confirm and site_retry can take up to 25 s per product;
    // use waitUntil so Vercel keeps the function alive after the 200 is sent.
    waitUntil(handleSiteCallback(chatId, msgId, data).catch((e) =>
      console.error("[site_callback] error:", e.message)
    ));
    return;
  }
}

module.exports = { handleCallbackQuery, MODE_SELECT_KEYBOARD };