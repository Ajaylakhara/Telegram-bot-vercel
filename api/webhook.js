const { db, isFirebaseReady } = require("../routing/lib/firebase");
const { sendMessage } = require("../routing/lib/telegram");
const { squareImage, sendSquarePhoto } = require("../routing/lib/image");
const { parseMultiProduct } = require("../routing/lib/parser");
const { scrapeProduct, sleep } = require("../routing/lib/scraper");
const { createKeySession, flushKeySession } = require("../routing/lib/scraperKeys");
const { isSettingsCommand, handleSettingsCommand } = require("../routing/lib/settingsMenu");
const { pausedNotice } = require("../routing/lib/pauseGate");
const { MODE_FIELDS, formatCaption } = require("../routing/lib/format");
const { isInventoryMessage, handleInventoryMessage } = require("../routing/lib/inventory");
const { handleCallbackQuery, MODE_SELECT_KEYBOARD } = require("../routing/lib/callbacks");
const { waitUntil } = require("@vercel/functions");
const { mailchimpErrorMessage } = require("../routing/lib/mailchimpFlow");
const { sitePreviewFlow, websitePreviewFlow, siteConfigured } = require("../routing/lib/website");


/**
 * Prepares the 500x500 white-background version of every product image in
 * parallel (before replies are sent), so many products don't add up in time.
 * Stores the Buffer on product._sq (never saved to Firestore).
 */
async function prepareSquareImages(products, fields) {
  if (!new Set(fields).has("image")) return;
  await Promise.all(
    products.map(async (p) => {
      if (p.image && typeof p.image === "string" && p.image.startsWith("http")) {
        p._sq = await squareImage(p.image);
      }
    })
  );
}

/**
 * Sends one formatted reply for a scraped product, respecting the user's
 * selected fields for the active mode (text-only, image-only, or both).
 */
async function sendProductReply(chatId, mode, product, fields) {
  const fieldSet = new Set(fields);
  const wantImage = fieldSet.has("image");
  const hasImage = wantImage && product.image && typeof product.image === "string" && product.image.startsWith("http");
  const textFields = fields.filter((f) => f !== "image");
  const onlyImage = wantImage && textFields.length === 0;
  const caption = onlyImage ? "" : formatCaption(mode, product, fields);

  // Only "Image" selected
  if (onlyImage) {
    if (hasImage) {
      const pj = await sendSquarePhoto(chatId, product.image, undefined, {}, product._sq);
      if (pj.ok) return;
      console.log(`[send] sendPhoto (image-only) failed: ${pj.description}`);
    }
    return; // nothing to send if image wanted but unavailable, and no text fields
  }

  // Image not selected at all — always plain text
  if (!wantImage) {
    await sendMessage(chatId, caption);
    return;
  }

  // Image selected + text fields present — try photo+caption, fall back to text
  let sent = false;
  if (hasImage) {
    const photoJson = await sendSquarePhoto(chatId, product.image, caption, {}, product._sq);
    if (photoJson.ok) sent = true;
    else console.log(`[send] sendPhoto failed: ${photoJson.description}`);
  }
  if (!sent) await sendMessage(chatId, caption);
}

async function standardProductFlow(chatId, mode, products, fields) {
  // One settings read for this whole flow (it also tells us whether the bot is paused).
  const keySessionPromise = createKeySession();
  try {
    // PAUSE GATE: once the session is ready, before the "Scraping..." message and before any fetch.
    const keySession = await keySessionPromise;
    if (keySession.paused) {
      await pausedNotice(chatId, sendMessage);
      return;
    }

    const acknowledgement = await sendMessage(
      chatId,
      `🔍 Scraping ${products.length} product(s)… please wait.`
    );
    if (!acknowledgement.ok) {
      console.error("[handler] Could not send product-processing acknowledgement:", acknowledgement.description);
    }

    const scrapedResults = await Promise.all(
      products.map((p) => scrapeProduct(p.url, 0, null, keySession).then((info) => ({ ...p, ...info })))
    );

    await prepareSquareImages(scrapedResults, fields);
    for (const product of scrapedResults) {
      await sendProductReply(chatId, mode, product, fields);
      if (scrapedResults.length > 5) await sleep(200);
    }
  } catch (err) {
    console.error("[handler] Product processing failed:", err);
    const result = await sendMessage(
      chatId,
      "⚠️ Product processing failed. Please try again."
    );
    if (!result.ok) {
      console.error("[handler] Could not send product-processing failure notice:", result.description);
    }
  } finally {
    // Waits for the key session's background writes and alerts (never throws).
    await flushKeySession(keySessionPromise);
  }
}

// ---------------------------------------------------------------------------
// Mailchimp helpers
// ---------------------------------------------------------------------------

/**
 * STEP 1 of the new mail flow:
 * Scrape products, show a preview to the user, then show a
 * \u201cCreate Mailchimp Draft\u201d button. Scraped data is stored in Firestore
 * so the button handler can retrieve it without re-scraping.
 *
 * @param {string|number} chatId
 * @param {object[]}      parsedProducts  - Output of parseMultiProduct()
 * @param {string[]}      fields          - Enabled field keys from Firestore
 */
async function mailPreviewFlow(chatId, parsedProducts, fields) {
  // One settings read for this whole flow (it also tells us whether the bot is paused).
  const keySessionPromise = createKeySession();
  try {
    // PAUSE GATE: once the session is ready, before the "Scraping..." message and before any fetch.
    // Nothing is written to mailPending while paused.
    const keySession = await keySessionPromise;
    if (keySession.paused) {
      await pausedNotice(chatId, sendMessage);
      return;
    }

    await sendMessage(chatId, `\uD83D\uDD0D Scraping ${parsedProducts.length} product(s)\u2026 please wait.`);

    // Scrape all products in parallel
    const results = await Promise.all(
      parsedProducts.map(async (p) => {
        const info = await scrapeProduct(p.url, 0, null, keySession);
        return { ...p, ...info, _ok: !!info.name };
      })
    );

    const successful = results.filter((r) => r._ok);
    const failed     = results.filter((r) => !r._ok);

    if (successful.length === 0) {
      await sendMessage(chatId, mailchimpErrorMessage("all_scraped_failed"));
      return;
    }

    // Save scraped data to Firestore so the button handler can use it.
    // previewId ties the buttons of THIS preview to THIS data (a newer preview
    // overwrites the doc, and old buttons must not act on the new data).
    const previewId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const pendingRef = db.collection("mailPending").doc(String(chatId));
    await pendingRef.set({
      products: successful,
      fields,
      createdAt: Date.now(),
      previewId,
      processing: false,
      processingAt: 0,
    });

    const sel = new Set(fields);
    await prepareSquareImages(successful, fields);

    // Send each product as a SEPARATE message (with photo if image selected).
    // Plain text on purpose: product names/URLs often contain _ or * which
    // break Telegram's Markdown parser and made messages disappear.
    for (let i = 0; i < successful.length; i++) {
      const p = successful[i];
      const fmtUnits = p.units ? Number(p.units).toLocaleString("en-US") : null;
      const lines = [];
      lines.push(`\uD83D\uDCE6 Product ${i + 1} of ${successful.length}`);
      if (sel.has("subject")) {
        const subjectName = p.brand || p.name || "Product";
        lines.push(`\uD83D\uDCE7 Subject: ${subjectName} @ ${p.price || "N/A"}/unit | ${fmtUnits || "N/A"} Units`);
      }
      if (sel.has("name")  && p.name)    lines.push(`Name: ${p.name}`);
      if (sel.has("price") && p.price)   lines.push(`Price: ${p.price}`);
      if (sel.has("units") && fmtUnits)  lines.push(`Units: ${fmtUnits}`);
      if (p.exp)                          lines.push(`Exp: ${p.exp}`);
      if (sel.has("upc")   && p.upc)    lines.push(`UPC: ${p.upc}`);
      if (sel.has("link")  && p.url)    lines.push(`Link: ${p.url}`);
      if (sel.has("image") && p.image)  lines.push(`\uD83D\uDDBC\uFE0F Image: included`);

      const caption = lines.join("\n");

      const hasValidImage = sel.has("image") && p.image && typeof p.image === "string" && p.image.startsWith("https");
      if (hasValidImage) {
        const photoRes = await sendSquarePhoto(chatId, p.image, caption, {}, p._sq);
        if (!photoRes.ok) await sendMessage(chatId, caption);
      } else {
        await sendMessage(chatId, caption);
      }
    }

    // Failed products note
    if (failed.length > 0) {
      await sendMessage(chatId,
        `\u26A0\uFE0F ${failed.length} product(s) could not be scraped:\n` +
        failed.map((f) => `  \u2022 ${f.url}`).join("\n")
      );
    }

    // Final confirm message with buttons
    const confirmKeyboard = {
      inline_keyboard: [[
        { text: "\u2705 Create Mailchimp Draft", callback_data: `mc_confirm:${previewId}` },
        { text: "\u274C Cancel",                   callback_data: `mc_cancel:${previewId}`  },
      ]],
    };

    await sendMessage(
      chatId,
      `\u2705 All ${successful.length} product${successful.length > 1 ? "s" : ""} scraped above.\nReady to create the Mailchimp draft campaign?`,
      { reply_markup: confirmKeyboard }
    );

  } catch (err) {
    console.error("[MAIL_PREVIEW] error:", err.message);
    await sendMessage(chatId, "\u274C Something went wrong while scraping. Please try again.").catch(() => {});
  } finally {
    // Waits for the key session's background writes and alerts (never throws).
    await flushKeySession(keySessionPromise);
  }
}

/**
 * Allow-list: ALLOWED_CHAT_IDS="123,456".
 * FAIL CLOSED: if the variable is empty/unset nobody is allowed, because this
 * bot can spend scraper credits, create Mailchimp drafts and publish to the website.
 */
function isAllowedChat(chatId) {
  const raw = (process.env.ALLOWED_CHAT_IDS || "").trim();
  if (!raw) return false;
  return raw.split(",").map((x) => x.trim()).includes(String(chatId));
}

/** Deletes dedup markers older than 24 h (Telegram never retries that late). */
async function cleanupProcessedUpdates() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const snap = await db.collection("processedUpdates").where("ts", "<", cutoff).limit(300).get();
  if (snap.empty) return;
  const batch = db.batch();
  snap.docs.forEach((d) => batch.delete(d.ref));
  await batch.commit();
}

module.exports = async (req, res) => {
  // Health check endpoint — visit /api/webhook in a browser to diagnose issues
  if (req.method !== "POST") {
    const health = {
      status: "ok",
      timestamp: new Date().toISOString(),
      env: {
        BOT_TOKEN: !!(process.env.BOT_TOKEN || "").trim(),
        FIREBASE_PROJECT_ID: !!(process.env.FIREBASE_PROJECT_ID || "").trim(),
        FIREBASE_CLIENT_EMAIL: !!(process.env.FIREBASE_CLIENT_EMAIL || "").trim(),
        FIREBASE_PRIVATE_KEY: (process.env.FIREBASE_PRIVATE_KEY || "").trim().length > 100,
        SCRAPER_API_KEY: !!(process.env.SCRAPER_API_KEY || "").trim(),
        MAILCHIMP_API_KEY: !!(process.env.MAILCHIMP_API_KEY || "").trim(),
        MAILCHIMP_LIST_ID: !!(process.env.MAILCHIMP_LIST_ID || "").trim(),
        SITE_URL: !!(process.env.SITE_URL || "").trim(),
        SITE_API_SECRET: !!(process.env.SITE_API_SECRET || "").trim(),
        ALLOWED_CHAT_IDS: !!(process.env.ALLOWED_CHAT_IDS || "").trim(),
      },
      security: {
        // Informational: the bot works without it, but forged updates are only blocked when set.
        TELEGRAM_WEBHOOK_SECRET: !!(process.env.TELEGRAM_WEBHOOK_SECRET || "").trim(),
      },
      firebase: isFirebaseReady ? "ready" : "NOT READY — check env vars",
    };
    const allOk = Object.values(health.env).every(Boolean) && isFirebaseReady;
    health.status = allOk ? "healthy" : "degraded — missing env vars";
    return res.status(200).json(health);
  }

  // Optional: Telegram sends this header when setWebhook was called with secret_token.
  const secret = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  if (secret && req.headers["x-telegram-bot-api-secret-token"] !== secret) {
    return res.status(401).send("Unauthorized");
  }

  const body = req.body;
  if (!body) return res.status(200).send("OK");

  // /start is intentionally handled before Firebase checks. It only needs the
  // Telegram API, so users can still open the mode menu during a Firestore outage.
  const incomingMessage = body.message?.text;
  const incomingChatId = body.callback_query?.message?.chat?.id ?? body.message?.chat?.id;

  // ----- Allow-list (applies to EVERYTHING, including /start) -----
  if (incomingChatId && !isAllowedChat(incomingChatId)) {
    console.log(`[handler] Ignoring update from non-allowed chat ${incomingChatId}`);
    // Only when the allow-list is not configured at all, tell the chat its id so the
    // admin can add it. Once a list exists, strangers get no reply.
    if (!(process.env.ALLOWED_CHAT_IDS || "").trim() && body.message) {
      await sendMessage(
        incomingChatId,
        `⛔ This bot is not enabled for this chat yet.\nChat ID: ${incomingChatId}\nAsk the admin to add it to ALLOWED_CHAT_IDS.`
      ).catch(() => {});
    }
    return res.status(200).send("OK");
  }

  if (incomingMessage && incomingChatId) {
    const trimmedLower = incomingMessage.trim().toLowerCase();
    if (trimmedLower === "/start" || trimmedLower === "start" || trimmedLower.startsWith("/start@")) {
      await sendMessage(incomingChatId, "Please select a mode:", { reply_markup: MODE_SELECT_KEYBOARD });
      return res.status(200).send("OK");
    }
  }

  // ----- Firebase guard -----
  // If Firebase failed to init (missing env vars), respond with an error message
  // instead of crashing silently. /start still works without Firestore.
  if (!isFirebaseReady) {
    console.error("[handler] Firebase not initialized — check env vars in Vercel dashboard.");
    if (incomingChatId) {
      await sendMessage(incomingChatId,
        "\u26A0\uFE0F Bot is temporarily unavailable (configuration error). " +
        "Please contact the admin."
      ).catch(() => {});
    }
    return res.status(200).send("OK");
  }

  // ----- Deduplication (Telegram retries webhooks that don't respond in ~5s) -----
  // create() is atomic: it fails with ALREADY_EXISTS if another request got there
  // first, so two simultaneous retries can never both be processed.
  const updateId = body.update_id;
  if (updateId) {
    try {
      await db.collection("processedUpdates").doc(String(updateId)).create({
        ts: Date.now(),
        // Optional: add a Firestore TTL policy on "expireAt" to purge these automatically.
        expireAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
    } catch (err) {
      if (err && (err.code === 6 || /already exists/i.test(err.message || ""))) {
        console.log(`[handler] Duplicate update_id ${updateId}, ignoring.`);
        return res.status(200).send("OK");
      }
      // Firestore hiccup: better to process the update than to drop it or return a 500.
      console.error("[handler] Dedup check failed, continuing without it:", err.message);
    }
    // Housekeeping (~2% of requests): remove old markers so the collection can't grow forever.
    if (Math.random() < 0.02) {
      waitUntil(cleanupProcessedUpdates().catch((e) => console.error("[cleanup] failed:", e.message)));
    }
  }

  try {
    // ----- Button click (mode selection / field toggling) -----
    if (body.callback_query) {
      await handleCallbackQuery(body);
      return res.status(200).send("OK");
    }

    const message = body.message?.text;
    const chatId = body.message?.chat?.id;
    if (!message || !chatId) return res.status(200).send("OK");

    // ----- /settings (admin menu) -----
    // Before the mode guard on purpose: an admin with no saved mode must be able to open it,
    // and it never reads or writes userModes. Private chats and admins only (checked inside).
    if (isSettingsCommand(message)) {
      await handleSettingsCommand(body.message);
      return res.status(200).send("OK");
    }

    // ----- Load saved mode + fields -----
    const modeDoc = await db.collection("userModes").doc(String(chatId)).get();

    const mode = modeDoc.exists ? modeDoc.data().mode : null;
    // An empty saved list (old "None" selection) falls back to the mode's default fields.
    const savedList = modeDoc.exists ? (modeDoc.data().fields || {})[mode] : null;
    const savedFields = modeDoc.exists
      ? (Array.isArray(savedList) && savedList.length > 0 ? savedList : MODE_FIELDS[mode])
      : null;

    if (!mode) {
      await sendMessage(chatId, "Please use /start to select a mode first.");
      return res.status(200).send("OK");
    }

    // ----- Inventory / wholesale fast-path (auto-detected) -----
    if (isInventoryMessage(message)) {
      // Register the background work BEFORE responding (required on Vercel),
      // otherwise the function can be frozen right after the response is sent.
      waitUntil(handleInventoryMessage(chatId, message).catch((e) => console.error("[inventory] error:", e)));
      return res.status(200).send("OK");
    }

    // ----- Standard multi-product scrape flow -----
    const products = parseMultiProduct(message);

    // Zero-products guard -- applies to ALL modes
    if (products.length === 0) {
      await sendMessage(chatId, "No product URLs found in your message. Please include at least one Amazon or Walmart link.");
      return res.status(200).send("OK");
    }

    // ----- Mail mode: scrape → preview → button -----
    if (mode === "mail") {
      const fields = savedFields || MODE_FIELDS[mode];
      // Register background work BEFORE sending the HTTP response (required by Vercel)
      waitUntil(mailPreviewFlow(chatId, products, fields));
      return res.status(200).send("OK");
    }

    // ----- Website mode: scrape → preview cards → category picker → publish -----
    if (mode === "website") {
      if (!siteConfigured()) {
        // No env vars set — fall through to standard card display below
      } else {
        // Register background work BEFORE the 200 response (Vercel requirement)
        waitUntil(websitePreviewFlow(chatId, products, savedFields || MODE_FIELDS[mode]));
        return res.status(200).send("OK");
      }
    }

    // ----- Standard flow (LinkedIn, or Website without SITE_* env) -----
    // Run in the background and answer Telegram immediately, like the other flows.
    // standardProductFlow sends the "Scraping..." notice and its own error message.
    console.log(`[handler] Scraping ${products.length} products in background...`);
    const fields = savedFields || MODE_FIELDS[mode];
    waitUntil(
      standardProductFlow(chatId, mode, products, fields).catch((e) =>
        console.error("[standard] error:", e)
      )
    );
    return res.status(200).send("OK");

  } catch (err) {
    console.error("[handler] Unhandled error:", err);
    if (incomingChatId) {
      await sendMessage(incomingChatId, "⚠️ Something went wrong. Please try again.").catch(() => {});
    }
  }

  return res.status(200).send("OK");
};
