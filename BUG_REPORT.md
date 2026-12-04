# Bug Report

Found by **reading the code** (branch `main`, commit `8f3f02b`). Nothing was run against live Telegram, Firestore, Mailchimp or ScraperAPI, so each item says how sure I am.
Companion to [PROJECT_OVERVIEW.md](PROJECT_OVERVIEW.md).

## ✅ Status: B-01 to B-13 are fixed

The descriptions below are kept as the record of what was wrong. What changed:

| ID | Fix |
|---|---|
| B-01 | LinkedIn / fallback flow now runs through `standardProductFlow` inside `waitUntil`; the webhook answers Telegram immediately. An unexpected error now tells the user. |
| B-02 | Website category summary is plain text (no Markdown). If the edit still fails, the summary is re-sent as a new message so the buttons always appear. `editMessageText` / `editMessageReplyMarkup` now log failures. |
| B-03 | **Fail closed:** with `ALLOWED_CHAT_IDS` empty nobody is allowed (the chat is told its ID once so it can be added). The allow-list also covers `/start`. `setup-webhook.js` now registers `secret_token` from `TELEGRAM_WEBHOOK_SECRET`. The parser only accepts amazon.com, a.co, amzn.to and walmart.com links. |
| B-04 | Dedup uses Firestore `create()` (atomic). If Firestore fails the update is still processed. Old markers are purged (about 2% of requests delete entries older than 24 h). |
| B-05 | "Create Draft" runs in `waitUntil`. Each finished draft is removed from `mailPending` immediately, a 40 s budget stops new drafts early, and the button can be pressed again to continue or retry without duplicates. |
| B-06 | Walmart `sku` is no longer used as the UPC. A UPC found by name search is accepted only if the result title shares at least 60% of the product's words. |
| B-07 | Done is refused when no field is selected. An empty saved list falls back to the mode defaults. |
| B-08 | Done with nothing pending (double click, old keyboard) is ignored. |
| B-09 | Buttons carry a `previewId` (`mc_confirm:<id>`). An old preview's buttons are refused, and previews expire after 30 minutes. |
| B-10 | The blocked-button message now tells the user to resend the links with price and units. |
| B-11 | `loadMasterHtml()` inlines `master.css` into a `<style>` tag and removes the `<script>`. `master.html` / `master.css` stay the source files. |
| B-12 | One 38 s budget per product across all retries. The Amazon structured call (costs credits) runs once. No retry on 401/403. The inventory re-scrape pass is skipped after 25 s. |
| B-13 | Exact hostname matching (`amazon.com`, `a.co`, `amzn.to`, `walmart.com`) in the scraper and the website link classifier. |

**Deploy note for B-03:** set `ALLOWED_CHAT_IDS` in Vercel **before** deploying, or the bot will refuse every chat. Then set `TELEGRAM_WEBHOOK_SECRET` in Vercel and `.env`, and run `node scripts/setup-webhook.js --force` to register it.

Not changed (still open): B-14 to B-17, and the `master.html` still has no rows for FOB / MOQ / Condition (part of B-11).

| ID | Sev | Area | One-line summary |
|---|---|---|---|
| ✅ B-01 | 🔴 High | webhook | LinkedIn mode scrapes **inline** before replying, and `standardProductFlow` is dead code |
| ✅ B-02 | 🔴 High | website | Product names go into a *Markdown* message → Telegram rejects it → the "Post to Website" button never appears |
| ✅ B-03 | 🔴 High | security | Webhook secret and chat allow-list are both off by default, so anyone can use the bot |
| ✅ B-04 | 🔴 High | webhook | Dedup is not atomic, never cleaned up, and drops the update if processing fails |
| ✅ B-05 | 🔴 High | mailchimp | Draft creation runs inline and sequentially. A timeout creates duplicate drafts on retry |
| ✅ B-06 | 🔴 High | scraper | Wrong data: Walmart SKU saved as UPC, and UPC guessed by fuzzy name search |
| ✅ B-07 | 🟠 Med | callbacks | Selecting "None" for fields behaves like "All" |
| ✅ B-08 | 🟠 Med | callbacks | Double-clicking ✔️ Done throws an error |
| ✅ B-09 | 🟠 Med | mailchimp | Old "Create Draft" buttons use the *newest* data; mail sessions never expire |
| ✅ B-10 | 🟠 Med | website | "Reply with the value to fill them in" has no handler behind it |
| ✅ B-11 | 🟠 Med | email | `master.html` links `master.css` / `master.js`, which can't load inside an email |
| ✅ B-12 | 🟠 Med | scraper | Worst-case scrape time is far above the 60 s function limit |
| ✅ B-13 | 🟠 Med | scraper/website | `includes("a.co")` matches non-Amazon domains |
| B-14 | 🟡 Low | inventory | `Retail value: $X` (with a colon) is not recognised |
| B-15 | 🟡 Low | website | Sends `status=active` but tells the user "Created as draft"; unusual field names |
| B-16 | 🟡 Low | website | Failed-product retry list can store image Buffers in Firestore; dead variables |
| B-17 | 🟡 Low | misc | Smaller issues (see the end) |

---

## 🔴 High

### ✅ B-01 (FIXED): Standard (LinkedIn) flow blocks the webhook; `standardProductFlow` is unused
- **Where:** [api/webhook.js:344-356](api/webhook.js#L344-L356) and [api/webhook.js:68-97](api/webhook.js#L68-L97)
- **What:** Mail, Website and Inventory use `waitUntil(...)` and return 200 straight away. **LinkedIn mode (and Website without `SITE_*`) scrapes and replies inline, before `res.send`.** The commit "implement standard product flow" added `standardProductFlow()` (with the "🔍 Scraping…" message and error handling), but **nothing calls it**.
- **Impact:** The function runs up to the 60 s limit, so a slow or blocked scrape gets the function killed and the user gets *no reply and no error*. Telegram sees a slow webhook. The user also never sees the "Scraping…" acknowledgement in LinkedIn mode.
- **Fix:** Replace the inline block with:
  ```js
  waitUntil(standardProductFlow(chatId, mode, products, savedFields || MODE_FIELDS[mode]));
  return res.status(200).send("OK");
  ```
- **Confidence:** High (confirmed by `grep`: the only mention of `standardProductFlow` is its definition).

### ✅ B-02 (FIXED): Website category summary breaks when a product name contains `_`, `*`, `` ` `` or `[`
- **Where:** [routing/lib/website.js:652-672](routing/lib/website.js#L652-L672)
- **What:** The summary uses `parse_mode: "Markdown"` and interpolates `catName` and every `p.name`. Scraped names often contain `_` or `*` (e.g. "Nature_Made", "5*"). Telegram answers `can't parse entities`. `editMessageText` in [telegram.js:104-114](routing/lib/telegram.js#L104-L114) **ignores the response**, so nothing is logged.
- **Impact:** The category-picker message stays as it was and the **✅ Post to Website** button never shows. The user is stuck. The code already knows about this problem: `mailPreviewFlow` has a comment saying Markdown "made messages disappear".
- **Fix:** Drop `parse_mode` (use plain text, as the mail preview does), or escape the Markdown. Also make the Telegram wrappers return and log `ok:false`.
- **Confidence:** High (Telegram behaviour is well known; the code path is clear).

### ✅ B-03 (FIXED): No authentication by default
- **Where:** [api/webhook.js:204-208](api/webhook.js#L204-L208), [api/webhook.js:235-238](api/webhook.js#L235-L238), [scripts/setup-webhook.js:120-123](scripts/setup-webhook.js#L120-L123)
- **What:**
  - `ALLOWED_CHAT_IDS` unset → **everyone** is allowed (the code says so).
  - `TELEGRAM_WEBHOOK_SECRET` is only checked if set, and `setup-webhook.js` **never sends `secret_token`** to `setWebhook`, so the check can never pass legitimately.
  - Your local `.env` has neither variable.
- **Impact:** Anyone who finds the bot username can:
  - burn ScraperAPI credits;
  - create Mailchimp drafts and send test emails;
  - **publish products to the live website** through `SITE_API_SECRET`;
  - make the server fetch arbitrary URLs (the parser accepts any `http(s)` link and `scrapeProduct` fetches it directly when ScraperAPI is unavailable).
  
  Anyone who finds the Vercel URL can also forge updates.
- **Fix:**
  1. Set `ALLOWED_CHAT_IDS` in Vercel.
  2. Generate `TELEGRAM_WEBHOOK_SECRET` and pass `secret_token` in `setWebhook`.
  3. Make the bot **deny by default** when the allow-list is empty.
  4. Restrict scraped URLs to `amazon.com`, `a.co`, `amzn.to` and `walmart.com`.
- **Confidence:** High for the code. I can't see what production has set. Check Vercel.

### ✅ B-04 (FIXED): Deduplication is racy, grows forever, and loses updates on failure
- **Where:** [api/webhook.js:274-284](api/webhook.js#L274-L284)
- **What:**
  - It does `get()` then `set()`. Two concurrent retries can both pass. Use `create()`, or a transaction.
  - `processedUpdates` documents are **never deleted**. Add a Firestore TTL policy on `ts`.
  - The id is recorded *before* the work. If the function dies or errors, Telegram's retry is dropped, so the update is lost.
  - The dedup block is outside the `try`. A Firestore error returns a 500 and triggers retries.
  - `/start` runs before dedup, so a retried `/start` sends two menus.
- **Confidence:** High.

### ✅ B-05 (FIXED): "Create Mailchimp Draft" runs inline and sequentially; partial failure → duplicates
- **Where:** [routing/lib/callbacks.js:143-149](routing/lib/callbacks.js#L143-L149), [routing/lib/mailchimpFlow.js:84-97](routing/lib/mailchimpFlow.js#L84-L97)
- **What:**
  - Each product takes about 4 Mailchimp calls (replicate, content, patch, test), each with a 15 s timeout. The loop is serial, and the whole thing is awaited inside the webhook request, not in `waitUntil` (the website callbacks do use `waitUntil`).
  - With many products, or Mailchimp being slow, the function can hit 60 s mid-loop. Some drafts already exist, `mailPending` is **not** deleted, and `processing` stays `true` for 120 s.
  - After that, pressing the button again recreates **all** drafts, including the ones already made.
- **Fix:** Wrap in `waitUntil`. Record per-product progress in `mailPending` (remove products as they succeed). Optionally run 2–3 in parallel.
- **Confidence:** Medium-high. It depends on product count and Mailchimp latency.

### ✅ B-06 (FIXED): Wrong data silently written into UPC
- **Where:** [scraper.js:471](routing/lib/scraper.js#L471) and [scraper.js:227-243](routing/lib/scraper.js#L227-L243)
- **What:**
  1. `else if (data.sku && isWalmart) result.upc = data.sku;`. A Walmart **SKU/item id is not a UPC**, yet it is shown and published as the UPC.
  2. `lookupUpcByName` takes `items[0].upc` of a **fuzzy text search** (first 60 chars of the name). It will often return a different product's barcode, and it is used for every product that lacks a UPC.
- **Impact:** Incorrect UPCs in emails, LinkedIn posts and on the website, where UPCs are used to detect duplicates.
- **Fix:** Only accept a Walmart UPC from `gtin`/`gtin13`/`__NEXT_DATA__`. For name search, require a close title match, or leave the UPC empty and show "N/A".
- **Confidence:** High for the SKU line. Medium for the name search (depends on UPCItemDB results).

---

## 🟠 Medium

### ✅ B-07 (FIXED): "⬜ None" is treated as "All"
- **Where:** [format.js:59-61](routing/lib/format.js#L59-L61), [webhook.js:36-40](api/webhook.js#L36-L40)
- **What:** Saving an empty field list is allowed. `formatCaption` falls back to *all* fields when the list is empty, while the mail preview prints only "Product N of M".
- **Fix:** Block **Done** when nothing is selected, or handle empty consistently.

### ✅ B-08 (FIXED): Pressing ✔️ Done twice (or on an old keyboard) throws
- **Where:** [callbacks.js:111-141](routing/lib/callbacks.js#L111-L141)
- **What:** After the first Done, `pendingMode` is `null`. The second click builds `fields: {[null]: undefined}` and Firestore rejects `undefined`. The error is only logged by the outer `catch`.
- **Fix:** `if (!pendingMode) return;` after reading the doc. Do the same for the other handlers.

### ✅ B-09 (FIXED): Stale Mailchimp buttons and no expiry
- **Where:** [webhook.js:134-139](api/webhook.js#L134-L139), [mailchimpFlow.js:49-56](routing/lib/mailchimpFlow.js#L49-L56)
- **What:** `mailPending` is keyed only by `chatId`. A new message overwrites it, so an **older preview's ✅ button creates drafts from the newest data**. There is also no TTL (the website flow has 30 minutes), so a preview from days ago still works.
- **Fix:** Store a `previewId` in the button's `callback_data` and compare it. Add a TTL check.

### ✅ B-10 (FIXED): "Reply with the value to fill them in" does nothing
- **Where:** [website.js:571-574](routing/lib/website.js#L571-L574)
- **What:** When name, price or units is missing, the blocked button promises a reply flow, but no code handles it. Replying goes to `parseMultiProduct` and gets "No product URLs found". Price and units come only from the original message.
- **Fix:** Reword to "Send the links again with price and units", or implement the follow-up edit.

### ✅ B-11 (FIXED): Email template depends on files an email can't load
- **Where:** [master.html:10](routing/templates/master.html#L10), [master.html:414](routing/templates/master.html#L414)
- **What:** The HTML has `<link href="master.css">` and `<script src="master.js">`. Email clients and Mailchimp won't resolve relative paths, and scripts are stripped. The classes `outerPad`, `textCell`, `iconCell`, `stackCell` and `btnWide` rely on that CSS (mobile stacking and padding).
- **Related:** the template only has markers for NAME, IMAGE, PRICE, UNITS, EXP, UPC and LINK. The code also tries to remove BRAND, FOB, MOQ, CONDITION and ASIN. Those markers don't exist, so **FOB, MOQ and Condition from the message never reach the email**.
- **Fix:** Inline the CSS into a `<style>` block or run a CSS inliner before upload. Remove the `<script>`. Add marker rows if FOB/MOQ are wanted in the email.
- **Confidence:** High for the dead links. I did not render the email.

### ✅ B-12 (FIXED): Scrape time budget is larger than the function limit
- **Where:** [scraper.js:160-224](routing/lib/scraper.js#L160-L224), [scraper.js:434-439](routing/lib/scraper.js#L434-L439)
- **What:**
  - One attempt can take 20 s (structured API) + 4 s (UPC lookup) + 30 s (ScraperAPI page) + 10 s (direct fetch).
  - There are 3 attempts. **Each retry re-runs the structured Amazon API** and so spends credits again.
  - `maxDuration` is 60 s (see [vercel.json](vercel.json)).
  - The Walmart Googlebot/Bingbot header switch on retries only affects the *direct* fetch, not ScraperAPI, so the retries mostly repeat the same request.
- **Fix:** Add one overall deadline per product (about 25 s). Skip the structured call on retries. Don't retry on a quota or auth error.

### ✅ B-13 (FIXED): `includes("a.co")` treats other sites as Amazon
- **Where:** [scraper.js:291-295](routing/lib/scraper.js#L291-L295), [scraper.js:788-789](routing/lib/scraper.js#L788-L789), [website.js:104](routing/lib/website.js#L104)
- **What:** `"https://www.ikea.com"` and `"https://www.alibaba.com"` contain `a.co`. They get the Amazon user agent and selectors. In the website flow a non-Amazon link would be classified as `amz_link`.
- **Fix:** Compare the hostname exactly (`a.co`, `amzn.to`, `*.amazon.com`).

---

## 🟡 Low

- **B-14: Inventory regex.** [inventory.js:13](routing/lib/inventory.js#L13) and [inventory.js:22](routing/lib/inventory.js#L22) need `retail value $X` with no colon. "Retail Value: $50,000" is not detected, while `Asking price:` is. Allow `[-–:]?`.
- **B-15: Website status wording.** [website.js:24-30](routing/lib/website.js#L24-L30) sends `status: "active"`, but [website.js:493](routing/lib/website.js#L493) tells the user "Created as draft". Check which is true on the Laravel side. The field names `quntity` and `minimum_quntity` look like typos. Confirm they match the API.
- **B-16: Website retry data.** In [website.js:463-466](routing/lib/website.js#L463-L466), failed products still carry their `_sq` image Buffer when saved back to Firestore. Many of them can exceed the 1 MB doc limit. The error is swallowed by `.catch`, so the list isn't trimmed, and **a retry could republish the products that already succeeded**. Strip `_sq` first. Also, `allMissingRequired` ([line 421](routing/lib/website.js#L421)) and `categories` ([line 418](routing/lib/website.js#L418)) are unused, so required fields are only enforced by which button is shown.
- **B-17: Other small things**
  - [package.json](package.json): `"main": "Api/webhook.js"` has the wrong case (the folder is `api`). No `engines` field, but the code needs Node 18+ (`AbortSignal.timeout`, global `fetch`, `FormData`, `Blob`).
  - [telegram.js](routing/lib/telegram.js): no handling of HTTP 429 `retry_after`. `editMessageText` and `editMessageReplyMarkup` swallow API errors.
  - The public health endpoint ([webhook.js:211-232](api/webhook.js#L211-L232)) reveals which env vars are configured.
  - `/start` is handled before the allow-list check. `/start <payload>` is not matched.
  - [parser.js:35](routing/lib/parser.js#L35): `\S+` includes trailing `)` or `,` in the URL.
  - [website.js:560-568](routing/lib/website.js#L560-L568): the "Use same category for all" button only prints a message (it is a no-op).
  - Only leaf categories can be selected. A parent category can never be assigned.
  - Mail: if some drafts fail and some succeed, `mailPending` is deleted, so the failed ones can't be retried without resending. If a replicate succeeds but a later call fails, an orphan "Copy of…" draft is left in Mailchimp.
  - UPCItemDB's *trial* endpoints have a low daily limit per IP. On Vercel's shared IPs they will often fail, and the failure is silent ([scraper.js:240](routing/lib/scraper.js#L240), [scraper.js:265](routing/lib/scraper.js#L265)).
  - [.gitignore](.gitignore) ignores every `*.json` except three named files, so any new JSON file will silently not be committed.
  - [setup-webhook.js:22-23](scripts/setup-webhook.js#L22-L23) hard-codes `telegram-product-bot-ecru.vercel.app` as the default URL.
  - `git status` shows `README.md`, `PROJECT_OVERVIEW.md`, `BUG_FIX_PLAN.md` and `mailchimp_integration_plan.md` as **deleted** in the working tree. They are still in `HEAD`. `README.md`, `BUG_FIX_PLAN.md` and `mailchimp_integration_plan.md` are *not* restored. `PROJECT_OVERVIEW.md` has been rewritten to match the current code.

---

## Suggested fix order
1. **B-03** (auth) — config only, biggest risk.
2. **B-01** (use `waitUntil` + `standardProductFlow`) — one small edit.
3. **B-02** (Markdown in the website summary) — one small edit.
4. **B-06** (stop writing wrong UPCs).
5. **B-05** and **B-04**.
6. The rest, as time allows.
