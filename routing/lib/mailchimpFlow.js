/**
 * STEP 2 of the mail flow (the "Create Mailchimp Draft" button):
 * loads the scraped products saved by the preview step, fills the master email
 * (routing/templates/master.html), creates a DRAFT campaign in Mailchimp and
 * sends a test email. It never sends to the audience.
 *
 * Safety properties:
 *  - Each product that succeeds is REMOVED from mailPending straight away, so a
 *    retry (after a timeout or a partial failure) never recreates finished drafts.
 *  - A time budget stops the loop before Vercel's function limit; whatever is left
 *    stays in mailPending and the button can simply be pressed again.
 *  - previewId ties the button to the preview it was shown on (old buttons can't
 *    act on newer data) and previews expire after 30 minutes.
 */

"use strict";

const { db } = require("./firebase");
const { sendMessage, editMessageReplyMarkup } = require("./telegram");
const { createCampaignDraft, getMailchimpDc } = require("./mailchimp");
const {
  generateMailchimpHTML,
  getTemplateName,
  buildSubject,
  loadMasterHtml,
} = require("./mailchimpTemplate");

// Preview sessions older than this are refused (matches the website flow).
const SESSION_TTL_MS = 30 * 60 * 1000;
// Stop STARTING new drafts after this long (function limit is 60 s; one draft
// takes a few seconds, so this leaves room to finish the current one + report).
const TIME_BUDGET_MS = 40 * 1000;

/** Maps error codes to Telegram-safe messages (no internal details exposed). */
function mailchimpErrorMessage(code) {
  const map = {
    config_missing:
      "❌ Mailchimp is not configured. Check MAILCHIMP_API_KEY and MAILCHIMP_MASTER_CAMPAIGN_ID.",
    master_campaign_not_found:
      "❌ Master campaign not found in Mailchimp.\nCheck MAILCHIMP_MASTER_CAMPAIGN_ID.",
    master_file_missing: "❌ Master email file (routing/templates/master.html) could not be read.",
    marker_missing:
      "❌ Master email is missing the product block markers.\nCheck routing/templates/master.html.",
    all_scraped_failed: "❌ Could not scrape any products. No Mailchimp draft was created.",
    auth_failed: "❌ Mailchimp authentication failed. Check the API key.",
    rate_limited: "❌ Mailchimp rate limit reached. Please try again in a moment.",
    server_error: "❌ Mailchimp server error. Please try again.",
    network_error: "❌ Could not connect to Mailchimp. Please try again.",
    bad_request: "❌ Mailchimp rejected the draft. Please try again.",
    not_found: "❌ Mailchimp could not find the item. Please try again.",
  };
  return map[code] || "❌ An unexpected error occurred. Please try again.";
}

/**
 * @param {string|number} chatId
 * @param {{previewId?: string|null, msgId?: number|null}} [opts]
 *        previewId - id of the preview the pressed button belongs to
 *        msgId     - the preview message (its buttons are removed when all done)
 * @returns {Promise<boolean>} true when at least one draft was created
 */
async function createMailchimpDraftFlow(chatId, opts = {}) {
  const { previewId = null, msgId = null } = opts;
  const startedAt = Date.now();
  const pendingRef = db.collection("mailPending").doc(String(chatId));

  const removeButtons = () =>
    msgId
      ? editMessageReplyMarkup(chatId, msgId, { inline_keyboard: [] }).catch(() => {})
      : Promise.resolve();

  // Claim the pending data atomically so a double-click can't create two drafts.
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(pendingRef);
    if (!snap.exists) return { state: "missing" };
    const d = snap.data();
    if (previewId && d.previewId && d.previewId !== previewId) return { state: "stale" };
    if (Date.now() - (d.createdAt || 0) > SESSION_TTL_MS) return { state: "expired" };
    if (d.processing && Date.now() - (d.processingAt || 0) < 120000) return { state: "busy" };
    tx.update(pendingRef, { processing: true, processingAt: Date.now() });
    return { state: "ok", data: d };
  });

  if (claim.state === "missing") {
    await sendMessage(chatId, "❌ No pending product data found. Please send the product link(s) again.");
    await removeButtons();
    return false;
  }
  if (claim.state === "stale") {
    await sendMessage(
      chatId,
      "⚠️ This preview is outdated: a newer preview replaced it. Please use the buttons on the latest preview."
    );
    await removeButtons();
    return false;
  }
  if (claim.state === "expired") {
    await pendingRef.delete().catch(() => {});
    await sendMessage(chatId, "⏳ This preview expired (30 minutes). Please send the product link(s) again.");
    await removeButtons();
    return false;
  }
  if (claim.state === "busy") {
    await sendMessage(chatId, "⏳ A draft is already being created. Please wait a moment.");
    return false;
  }

  const { products, fields } = claim.data;

  try {
    await sendMessage(
      chatId,
      `📧 Creating ${products.length} separate Mailchimp draft(s) — one per product… please wait.`
    );

    const masterHtml = loadMasterHtml();

    let dc = "us1";
    try { dc = getMailchimpDc(); } catch (_) { /* non-critical */ }

    const successes = [];
    const failures  = [];
    const done = new Set();   // indexes of products that now have a draft
    let attempted = 0;

    // Create ONE draft per product
    for (let i = 0; i < products.length; i++) {
      if (Date.now() - startedAt > TIME_BUDGET_MS) break; // leave the rest for the next press
      attempted++;
      const singleProduct = [products[i]];
      try {
        const html    = generateMailchimpHTML(masterHtml, singleProduct, fields);
        const subject = buildSubject(singleProduct);
        const title   = getTemplateName(singleProduct);

        const result = await createCampaignDraft({ subject, title, html });
        successes.push({ result, product: products[i] });
        done.add(i);

        // Record progress immediately: if this function is killed later, a retry
        // must not recreate drafts that already exist.
        const left = products.filter((_, idx) => !done.has(idx));
        await pendingRef.update({ products: left }).catch((e) =>
          console.error("[MAILCHIMP_DRAFT] could not save progress:", e.message)
        );
      } catch (err) {
        console.error(`[MAILCHIMP_DRAFT] product ${i + 1} failed:`, err.message, "| code:", err.code);
        failures.push({ product: products[i], code: err.code });
      }
    }

    const notReached = products.length - attempted;
    const remaining = products.filter((_, idx) => !done.has(idx)); // failed + not reached

    if (remaining.length === 0) {
      await pendingRef.delete().catch(() => {});
      await removeButtons();
    } else {
      // Keep the unfinished products and release the lock so the button works again.
      await pendingRef
        .update({ products: remaining, processing: false, processingAt: 0 })
        .catch(() => {});
    }

    // Build summary message
    const lines = [];

    if (successes.length > 0) {
      lines.push(`✅ ${successes.length} Mailchimp draft(s) created!\n`);
      for (let i = 0; i < successes.length; i++) {
        const { result, product } = successes[i];
        const label = product.brand || product.name || `Product ${i + 1}`;
        const link  = result.webId
          ? `https://${dc}.admin.mailchimp.com/campaigns/edit?id=${result.webId}`
          : `https://${dc}.admin.mailchimp.com/campaigns/`;
        const testLine = result.testSent
          ? `🧪 Test sent to: ${result.testEmails.join(", ")}`
          : result.testEmails?.length > 0
            ? "⚠️ Test email could not be sent."
            : "";
        lines.push(
          `📧 Draft ${i + 1}: ${label}\n` +
          `   Subject: ${result.subject}\n` +
          (testLine ? `   ${testLine}\n` : "") +
          `   🔗 ${link}`
        );
      }
      lines.push(`\n⚠️ NOT sent to your list. Review each draft in Mailchimp and press Send yourself.`);
    }

    if (failures.length > 0) {
      lines.push(`\n❌ ${failures.length} draft(s) failed:`);
      failures.forEach((f, i) => {
        const label = f.product.brand || f.product.name || `Product ${successes.length + i + 1}`;
        lines.push(`  • ${label} — ${mailchimpErrorMessage(f.code)}`);
      });
    }

    if (notReached > 0) {
      lines.push(`\n⏱ ${notReached} product(s) were not processed yet (time limit).`);
    }
    if (remaining.length > 0) {
      lines.push(
        `\n🔁 ${remaining.length} product(s) are still waiting. ` +
        `Press ✅ Create Mailchimp Draft again to ${failures.length > 0 ? "retry / continue" : "continue"}. ` +
        `Drafts that were already created will NOT be duplicated.`
      );
    }

    await sendMessage(chatId, lines.join("\n"));
    return successes.length > 0;
  } catch (err) {
    console.error("[MAILCHIMP_DRAFT] error:", err.message, "| code:", err.code);
    // Keep the pending data so the user can press the button again.
    await pendingRef.update({ processing: false }).catch(() => {});
    await sendMessage(chatId, mailchimpErrorMessage(err.code)).catch(() => {});
    return false;
  }
}

module.exports = { createMailchimpDraftFlow, mailchimpErrorMessage };
