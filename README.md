# 📦 Telegram Product & Inventory Bot

> **Version**: 1.0.0 (`package.json`)  
> **Runtime**: Node.js Serverless (Vercel Functions, 60 s `maxDuration`, Node 18+; all long-running work runs in the background through `waitUntil`)  
> **Platforms & Integrations**: Telegram Bot API, Firebase Firestore, ScraperAPI, UPCItemDB, Mailchimp Marketing API v3, Sharp Image Engine, ExcelJS  
> **Core Purpose**: Automated e-commerce product extraction (Amazon/Walmart), 500×500 image normalization, multi-channel copy generation (Mail, LinkedIn, Website), automated Mailchimp draft campaign generation with team test sends, and wholesale liquidation Excel sheet creation.

---

## 📑 Table of Contents

1. [Executive Overview](#-executive-overview)
2. [End-to-End System Architecture](#-end-to-end-system-architecture)
3. [Complete Project Working Flows](#-complete-project-working-flows)
   - [Flow 1: Inbound Webhook & Deduplication](#flow-1-inbound-webhook--deduplication)
   - [Flow 2: Mode Selection & Field Preferences (`/start`)](#flow-2-mode-selection--field-preferences-start)
   - [Flow 3: Standard Product Scraping & Normalization](#flow-3-standard-product-scraping--normalization)
   - [Flow 4: Automated Mailchimp Campaign Draft Pipeline](#flow-4-automated-mailchimp-campaign-draft-pipeline)
   - [Flow 5: Wholesale Liquidation & Excel Generator](#flow-5-wholesale-liquidation--excel-generator)
   - [Flow 6: Publish to Website](#flow-6-publish-to-website)
   - [Flow 7: `/settings` (admin menu)](#flow-7-settings-admin-menu)
4. [Scraping Engine & Fallback Cascade](#-scraping-engine--fallback-cascade)
5. [Image Processing Engine (Sharp)](#-image-processing-engine-sharp)
6. [Database Schema (Firestore)](#-database-schema-firestore)
7. [Repository File Map](#-repository-file-map)
8. [Environment Configuration](#-environment-configuration)
9. [Setup & Deployment](#-setup--deployment)
10. [Input Format Examples](#-input-format-examples)
11. [Mailchimp Design Notes](#-mailchimp-design-notes)
12. [Known Issues & Open Work](#-known-issues--open-work)
13. [Troubleshooting](#-troubleshooting)

---

## 🚀 Executive Overview

The **Telegram Product & Inventory Bot** transforms unstructured e-commerce product links and liquidation offers received in Telegram into structured, publication-ready assets.

Operators simply paste an Amazon or Walmart link along with operational figures (Price, Quantity/Units, Expiration date, FOB location). The system immediately resolves shortlinks, bypasses anti-bot verification, scrapes deep product metadata (ASIN, UPC, Brand, Name, Image, Pricing), centers product photos onto standard 500×500 white-background canvases, and routes the data to one of three workflows:
1. **Multi-Channel Social/Web Copy**: Formats clean copy tailored for LinkedIn B2B posts or website product catalogs.
2. **Mailchimp Draft Campaigns**: Automatically formats high-conversion email cards, injects them into a responsive HTML master template, creates a draft campaign in Mailchimp, and sends an immediate test email to team inboxes.
3. **Wholesale Deal Workbooks**: Detects bulk liquidation lots, computes unit economics, dynamically estimates missing retail prices, and produces a corporate-styled `.xlsx` workbook.

---

## 🏗️ End-to-End System Architecture

```mermaid
flowchart TD
    TG[Telegram User / Group Message] -->|HTTPS POST| VERCEL[api/webhook.js<br/>Vercel Serverless Function]

    subgraph Security & Deduplication
        VERCEL -->|1. Check Secret Token - only if TELEGRAM_WEBHOOK_SECRET is set| SEC{Token Valid?}
        SEC -->|No| R401[401 Unauthorized]
        SEC -->|Yes| ALLOW{Chat in ALLOWED_CHAT_IDS?<br/>empty list = nobody allowed}
        ALLOW -->|No| R200A[200 OK - Ignore]
        ALLOW -->|Yes| STARTCHK{Message is /start?}
        STARTCHK -->|Yes - answered before Firebase and dedup| START[Show Mode Selection Keyboard]
        STARTCHK -->|No| DEDUP{update_id in Firestore?}
        DEDUP -->|Yes| R200D[200 OK - Drop Duplicate]
        DEDUP -->|No| STORE_ID[Record update_id in processedUpdates]
    end

    subgraph Router & Message Classifier
        STORE_ID --> ROUTE{Incoming Payload Type}
        ROUTE -->|Callback Query| CB[routing/lib/callbacks.js<br/>Handle Buttons / Toggles / Mailchimp Confirm]
        ROUTE -->|Text message, no saved mode| NOMODE[Reply: Please use /start first]
        ROUTE -->|Text Message| CLASSIFY{isInventoryMessage?}
    end

    subgraph Branch 1: Wholesale Excel Generator
        CLASSIFY -->|Yes: Lot Deal Detected| INV[routing/lib/inventory.js<br/>handleInventoryMessage]
        INV --> WAIT1[Vercel waitUntil]
        WAIT1 --> EXCEL[Scrape items + Calculate Unit Economics + Build ExcelJS .xlsx]
        EXCEL --> TG_DOC[Send Telegram Document + Lot Summary]
    end

    subgraph Branch 2: Mail Mode & Mailchimp Pipeline
        CLASSIFY -->|No: Mode = 'mail'| MAIL_PREVIEW[api/webhook.js<br/>mailPreviewFlow]
        MAIL_PREVIEW --> WAIT2[Vercel waitUntil]
        WAIT2 --> SCRAPE_M[Scrape Products in Parallel + 500x500 Sharp Image]
        SCRAPE_M --> STORE_PENDING[Store scraped data in mailPending/chatId]
        STORE_PENDING --> PREVIEW_TG[Send Preview Cards + 'Create Mailchimp Draft' Button]
        
        CB -->|mc_confirm clicked| MC_EXEC[routing/lib/mailchimpFlow.js<br/>createMailchimpDraftFlow]
        MC_EXEC --> MC_API[Mailchimp API v3 - one draft per product, in the background (waitUntil):<br/>1. Replicate Master Campaign<br/>2. Inject Master HTML Template<br/>3. Set subject + title<br/>4. Dispatch Team Test Email]
        MC_API --> TG_MC_DONE[Send Success Message + Admin Edit URL]
    end

    subgraph Branch 3: Website Mode (when SITE_URL and SITE_API_SECRET are set)
        CLASSIFY -->|No: Mode = 'website'| WEB[routing/lib/website.js<br/>websitePreviewFlow via waitUntil]
        WEB --> WEB_PICK[Preview cards + Category Picker]
        CB -->|site_* buttons via waitUntil| WEB_PUB[publishSiteFlow -> Laravel API]
    end

    subgraph Branch 4: Standard Scraping (LinkedIn, or Website without SITE_* env)
        CLASSIFY -->|No: Mode = 'linkedin' (or 'website' without SITE_* env)| SCRAPE_STD[Scrape Products via routing/lib/scraper.js<br/>standardProductFlow via waitUntil]
        SCRAPE_STD --> SHARP_STD[500x500 White Canvas Normalization]
        SHARP_STD --> TG_CARDS[Send Formatted Text / Photo Cards to Telegram]
    end
```

---

## 🔄 Complete Project Working Flows

### Flow 1: Inbound Webhook & Deduplication

Telegram retries HTTP webhook requests every ~5 seconds if a 200 OK status code is not received immediately. To avoid duplicate processing and timeouts, the bot follows this protocol:

```mermaid
sequenceDiagram
    autonumber
    participant TG as Telegram API
    participant API as api/webhook.js
    participant DB as Firestore (processedUpdates)
    participant WORKER as Background Job (waitUntil)

    TG->>API: POST /api/webhook (JSON payload)
    API->>API: Verify x-telegram-bot-api-secret-token (only if TELEGRAM_WEBHOOK_SECRET is set)
    API->>API: Check chat is in ALLOWED_CHAT_IDS (empty list = refuse)
    API->>DB: create() processedUpdates/update_id (atomic)
    alt Already processed
        DB-->>API: ALREADY_EXISTS error
        API-->>TG: 200 OK (Drop duplicate)
    else First time received
        API->>WORKER: Register async task via Vercel waitUntil() (mail, website, inventory flows)
        API-->>TG: 200 OK (Immediately acknowledge receipt)
        WORKER->>WORKER: Execute Scraping / Excel / Mailchimp logic
    end
```

1. **Secret Token Verification**: Compares the incoming header `x-telegram-bot-api-secret-token` against `TELEGRAM_WEBHOOK_SECRET`. This is **only enforced when the env var is set**. If you set it, the webhook must also be registered with the same `secret_token` (Telegram `setWebhook`), otherwise every update is rejected with 401. `scripts/setup-webhook.js` registers it automatically from `TELEGRAM_WEBHOOK_SECRET`, so set the variable in `.env` and Vercel, then run it with `--force`.
2. **Chat Allowlist (fails closed)**: Only chats listed in `ALLOWED_CHAT_IDS` are served, including `/start`. Other chats are ignored silently. **If the variable is empty, nobody is served**: the chat gets one message with its own chat ID so the admin can add it. `/start` is answered before Firebase, so the mode menu still appears during a Firestore outage.
3. **Atomic Deduplication**: Creates `processedUpdates/{update_id}` with Firestore `create()`. If the document already exists, the request returns `200 OK` and halts, so two simultaneous retries can never both run. If Firestore itself fails, the update is processed anyway rather than dropped. About 2% of requests also delete markers older than 24 h.
4. **Non-blocking Execution**: The **standard (LinkedIn) flow**, **mail preview**, **website**, **inventory (Excel)**, the **"Create Mailchimp Draft"** button and the website `site_*` buttons all run via `@vercel/functions` `waitUntil()`, returning `200 OK` instantly. Each scrape has a 38 s budget, and the Mailchimp draft loop stops starting new drafts after 40 s (the rest stay pending for another button press).

---

### Flow 2: Mode Selection & Field Preferences (`/start`)

Users can customize output formats and select which fields appear in their generated posts. Each mode has its own field list and remembers its own selection:

| Mode | Selectable fields |
|:---|:---|
| 📧 Mail | Subject, Product Name, Price, Units, UPC, Link, Image |
| 💼 LinkedIn | UPC, Price, Units, Link, Image |
| 🌐 Website | Product Name, Price, Units, UPC, ASIN, Link, Image |

`Exp:` and `FOB:` lines are added automatically when Price or Units is selected. If only Image is selected, the photo is sent with no caption.

```mermaid
sequenceDiagram
    autonumber
    participant User as Operator
    participant TG as Telegram Bot
    participant CB as routing/lib/callbacks.js
    participant DB as Firestore (userModes)

    User->>TG: Send /start
    TG->>User: Display Mode Selection Keyboard: [Mail] [LinkedIn] [Website]
    User->>TG: Clicks "LinkedIn" (callback: "linkedin")
    TG->>CB: Callback query received
    CB->>DB: Save pendingMode = "linkedin"
    CB->>TG: Edit message to show Field Checkboxes:
    Note over TG: (LinkedIn fields shown)<br/>[✅ UPC] [✅ Price]<br/>[✅ Units] [✅ Link]<br/>[✅ Image]<br/>[☑️ All / ⬜ None]<br/>[↩️ Change Mode] [✔️ Done]
    User->>TG: Clicks field buttons to toggle ON/OFF
    CB->>DB: Update pendingFields
    CB->>TG: Re-render keyboard with updated checkmarks
    User->>TG: Clicks "✔️ Done" (callback: "fields_done")
    CB->>DB: Commit active mode and active field preferences
    CB->>TG: Confirm: "✅ LinkedIn mode set — showing: UPC, Price, Units, Link + Image. Now send your product data."
```

---

### Flow 3: Standard Product Scraping & Normalization

When a user posts links in **LinkedIn** mode (or **Website** mode when `SITE_URL` / `SITE_API_SECRET` are not set). This path runs in the background (`standardProductFlow` via `waitUntil`): the webhook answers Telegram at once, then the bot sends "🔍 Scraping…" followed by one reply per product:

```mermaid
sequenceDiagram
    autonumber
    participant User as Operator
    participant Parser as routing/lib/parser.js
    participant Scraper as routing/lib/scraper.js
    participant Sharp as routing/lib/image.js
    participant Format as routing/lib/format.js
    participant TG as Telegram

    User->>Parser: Message with Amazon / Walmart link(s) + Price + Units + Exp
    Parser->>Parser: Extract URL, Per-Item Price/Units, Exp, FOB
    Parser->>Scraper: Parallel scraping per product URL
    Scraper->>Scraper: Amazon structured API -> UPCItemDB ASIN lookup -> page fetch (ScraperAPI / direct) -> parse JSON-LD / Walmart __NEXT_DATA__ / DOM -> UPCItemDB name search (UPC only)
    Scraper-->>Sharp: Return product metadata + original image URL
    Sharp->>Sharp: Convert image to 500x500 px JPEG with pure white background
    Sharp-->>Format: Image buffer ready
    Format->>Format: Apply user's selected fields (Caption formatting)
    Format->>TG: Send Photo with Formatted Caption (sendSquarePhoto)
    TG-->>User: Delivers clean product card(s)
```

**Parsed Metadata Fields**:
- `url`: Product web link (Amazon / Walmart / shortlink)
- `units`: Lot unit quantity (e.g., `2400 Units`)
- `price`: Asking unit price (e.g., `$14.50`)
- `exp`: Expiration date (e.g., `Exp: 08/2026`)
- `fob`: FOB shipping point (e.g., `FOB: Los Angeles, CA`)
- `moq`: Minimum Order Quantity
- `condition`: Condition (e.g., `Brand New`, `Closeout`)

`price`, `units`, `exp`, `fob`, `moq` and `condition` come only from the operator's message. The scraper separately returns `name`, `brand`, `image`, `upc`, `asin` and `scrapedPrice` (the retail price found on the page). `scrapedPrice` is used by the Excel and Website flows only; it is never shown as the deal price in an email. `moq` is only sent to the website; `condition` is parsed but not used by any output.

---

### Flow 4: Automated Mailchimp Campaign Draft Pipeline

Mail mode uses a safe 2-step verification protocol to guarantee that marketing emails are never sent without operator review.

```mermaid
sequenceDiagram
    autonumber
    participant User as Operator
    participant TG as Telegram
    participant Flow as routing/lib/mailchimpFlow.js
    participant DB as Firestore (mailPending)
    participant MC as Mailchimp API v3

    User->>TG: Sends product links in Mail mode
    TG->>User: "🔍 Scraping X product(s)... please wait."
    TG->>DB: Save scraped products in mailPending/{chatId}
    TG->>User: Sends individual preview cards for each item
    TG->>User: Sends prompt with action buttons: [✅ Create Mailchimp Draft] [❌ Cancel]
    
    alt Operator cancels
        User->>TG: Clicks "❌ Cancel"
        TG->>DB: Delete mailPending/{chatId}
        TG->>User: "Draft creation cancelled."
    else Operator confirms
        User->>TG: Clicks "✅ Create Mailchimp Draft"
        TG->>DB: Run Firestore Transaction (checks processing flag to avoid double clicks)
        loop For EACH product (sequential - one draft per product)
        Flow->>MC: POST /campaigns/{MASTER_ID}/actions/replicate (copies audience, from name, reply-to)
        Flow->>MC: PUT /campaigns/{NEW_ID}/content (master.html filled with that one product)
        Flow->>MC: PATCH /campaigns/{NEW_ID} (subject_line + title)
        Flow->>MC: POST /campaigns/{NEW_ID}/actions/test (test email to MAILCHIMP_TEST_EMAILS)
        end
        Flow->>DB: Remove that product from mailPending/{chatId} (progress saved per draft; document deleted when none are left)
        Flow->>TG: Send confirmation + direct Mailchimp Admin Edit Link:
        Note over TG: "✅ N Mailchimp draft(s) created!<br/>🧪 Test sent to: team emails<br/>🔗 Edit link for each draft<br/>⚠️ NOT sent to your list"
    end
```

**Safety Guarantees**:
- `POST /campaigns/{id}/actions/send` is **never called**. Accidental broadcast to your mailing list is programmatically impossible.
- Merged product strings are sanitized and Mailchimp merge tags (`*|TAG|*`) are escaped to prevent template injection vulnerabilities.
- Firestore transactional locking prevents duplicate campaigns if an operator clicks the button twice in rapid succession (the lock goes stale after 120 s).
- **One draft per product**: a message with 3 links produces 3 separate drafts, each with a subject like `🚨BRAND @ $23/unit | 364 Units`.
- Email text uses the typed deal price only. UPC and Exp show "N/A" when empty.

**Retry behaviour**: drafts are created one after another in the background. Each success is removed from `mailPending` immediately, and after about 40 s no new draft is started. Failed or not-yet-processed products stay pending, the buttons stay on the preview, and pressing **✅ Create Mailchimp Draft** again continues with only those, so existing drafts are never duplicated.

**Preview safety**: the buttons carry a `previewId` (`mc_confirm:<id>`), so the buttons of an older preview can't act on a newer one. Previews expire after 30 minutes. At send time `loadMasterHtml()` inlines `master.css` into a `<style>` tag and removes `<script src="master.js">`, because an email can't load relative files. `master.html` has no rows for FOB, MOQ or Condition, so those values are not shown in the email.

---

### Flow 5: Wholesale Liquidation & Excel Generator

When messages represent bulk wholesale lots (e.g., multiple items with a stated total retail valuation and an asking price), the bot automatically switches into wholesale deal mode.

```mermaid
flowchart TD
    MSG[Incoming Message] --> CHECK{isInventoryMessage?<br/>'Retail value $X' AND 'Asking price $Y'<br/>OR 2+ URLs AND 'Asking Price - $X'}
    CHECK -->|Yes| PARSE[Parse Lot Economics & Individual Items]
    CHECK -->|No| STD[Standard Product Scraper Flow]

    PARSE --> SCRAPE[Parallel Scrape Products: Name, ASIN, UPC, Live Retail Price]
    SCRAPE --> CALC{Missing Retail Prices?}
    CALC -->|Yes| ESTIMATE[Estimate: (Stated Retail - known totals) / units of unpriced rows, applied as one unit price to each unpriced row]
    CALC -->|No| WORKBOOK[Generate ExcelJS Workbook]
    ESTIMATE --> WORKBOOK

    subgraph ExcelJS Styling
        WORKBOOK --> H[Row 2 Header: Navy Blue #1F497D with Bold White Text]
        WORKBOOK --> D[Data Rows: Soft Blue #DCE6F1 Zebra Striping]
        WORKBOOK --> F[Formatting: $#,##0.00 currency, clickable hyperlinks]
        WORKBOOK --> T[TOTAL Row: Gold #FFE599 with Total Units & Total Value, then an "Asking Price =" row]
    end

    T --> SEND_DOC[Send .xlsx Document to Telegram]
    T --> SEND_TEXT[Send Accompanying Lot Economics Summary Message]
```

**Generated Excel Columns**:
1. `Product Name`: Scraped clean product title
2. `Retail Price`: Unit retail price (scraped or dynamically estimated)
3. `Unit`: Quantity available
4. `UPC Code`: Extracted barcode
5. `ASIN Code`: Amazon 10-character identifier
6. `Product Link`: Live clickable URL
7. `Total Price`: Calculated product total (`Retail Price * Units`)

The workbook is sent as `inventory_deal.xlsx`, followed by a summary message: total units, calculated retail value, stated retail value, asking price and the % discount versus stated retail. Products that come back with no name are re-scraped up to 2 more times before the sheet is built. The `Retail value` figure must be written without a colon (`Retail value $50,000`); see [Known Issues](#-known-issues--open-work), B-14.

---

### Flow 6: Publish to Website

Runs in **Website mode** when `SITE_URL` and `SITE_API_SECRET` are configured. The whole pipeline (scrape, preview cards, category picker, publish) lives in `routing/lib/website.js` and runs through `waitUntil`.

```mermaid
sequenceDiagram
    autonumber
    participant U as Telegram User
    participant WH as api/webhook.js
    participant WS as routing/lib/website.js
    participant FS as Firestore sitePending
    participant L as Laravel API

    U->>WH: Paste product link(s) + price + units (Website mode)
    WH->>WS: websitePreviewFlow(chatId, products, fields) [waitUntil]
    WS->>WS: Scrape in parallel, build 500x500 images, send preview cards
    WS->>WS: sitePreviewFlow(chatId, successfulProducts)
    WS->>FS: set sitePending/{chatId} = { products, categoryId:null, processing:false }
    WS->>L: GET /api/bot/categories (15s timeout)
    L-->>WS: [{ id, name, parent_id }]
    WS->>FS: update sitePending.categories
    WS->>U: Category picker inline keyboard (paginated tree)

    U->>WH: Tap site_cat:12 (leaf category)
    WH->>WS: handleSiteCallback(chatId, msgId, "site_cat:12") [waitUntil]
    WS->>FS: update sitePending.categoryId = 12
    WS->>U: Category summary + [✅ Post to Website][🔁 Change Category][❌ Cancel] (the first button becomes "🚫 Post (missing fields)" if name, price or units is missing)

    U->>WH: Tap site_confirm
    WH->>WS: handleSiteCallback → publishSiteFlow [waitUntil]
    WS->>FS: Transaction: check/set processing=true (double-tap guard)
    loop max 3 concurrent
        WS->>L: POST /api/bot/products (multipart, 25s timeout)
        L-->>WS: 201 { id, edit_url, upc_exists } or 4xx error
    end
    WS->>FS: delete sitePending (all success) or update with failures
    WS->>U: ✅/❌ per-product result + edit URL + "🔄 Retry failed" if partial
```

**Session & limits**: `sitePending` expires after 30 minutes. A transaction lock blocks double-taps for 120 s. At most 3 products are published at the same time. Only leaf categories can be selected (a category that has children opens its sub-list). The category summary is plain text, so product names with `_` or `*` are safe. If the message edit still fails, it is re-sent as a new message so the buttons always appear.

**Field Mapping Summary**:

| Laravel Field | Source | Notes |
|---|---|---|
| `name` | `product.name` | Required |
| `price_unit` | `product.price` | `"$3.50"` → `3.5` |
| `quntity` | `product.units` | `"2,400"` → `2400` |
| `retail_price` | `product.scrapedPrice` | Float; omit if null |
| `minimum_quntity` | `product.moq` | Omit if null |
| `brand` | `product.brand` | Omit if empty |
| `location` | `product.fob` | Omit if null |
| `asin_no` | `product.asin` | Omit if empty |
| `upc` | `product.upc` | Omit if empty |
| `expiration_date` | `product.exp` | MM/YYYY → last day; omit if unparseable |
| `amz_link`/`walmart_link` | `product.url` | Decided by URL hostname |
| `image` | `product._sq` Buffer | JPEG multipart; omit if null |
| `condition` | `"New"` | Constant |
| `lead_time` | `"3-4 Days"` | Constant |
| `packaging` | `"Retail Packaging"` | Constant |
| `status` | `"active"` | Constant in `PRODUCT_CONSTANTS`. The bot's reply still says "Created as draft"; verify what the Laravel API does with this value (B-15). |
| `auto_delete` | `"true"` | Constant |

---

### Flow 7: `/settings` (admin menu)

Admins open an inline-keyboard menu with `/settings` **in a private chat with the bot**. It controls which ScraperAPI key the bot uses, auto-failover, admin alerts, a pause switch and a key test. The menu lives in [routing/lib/settingsMenu.js](routing/lib/settingsMenu.js); its state is the single Firestore document `botSettings/global` (see [Database Schema](#-database-schema-firestore)).

**Who and where**
- Only users listed in `ADMIN_USER_IDS` (numeric Telegram **user** IDs). The check runs on the sender's user ID for `/settings` and again on **every button press**. Empty or unset `ADMIN_USER_IDS` means nobody is an admin (fails closed).
- The admin's private chat must **also** be in `ALLOWED_CHAT_IDS`, because the allow-list runs before everything else, `/settings` included. (In a private chat the chat ID equals the user ID; that is a Telegram Bot API property, not something this repo checks.)
- A non-admin gets "⛔ /settings is for admins only." plus their own numeric ID. With `ADMIN_USER_IDS` empty the reply says `/settings` is switched off. In a group the bot only answers "Open /settings in a private chat with me."
- Routing: `/settings` is handled after the allow-list and the duplicate check but **before** the mode guard, so an admin with no saved mode can open it. It never reads or writes `userModes`.

**The main menu** (as rendered by the code; the first line `⏸️ BOT IS PAUSED since <UTC time> (UTC)` is added above it only while the bot is paused):

```
⚙️ Settings

Scraper key: Auto (now Key 1)
Auto-failover: ON
Failover only matters when a key is pinned (Auto always fails over).
Admin alerts: ON
OFF mutes per-key alerts only. The "all keys exhausted" alert is always sent.
Pause bot: OFF
Pausing stops all new scraping for everyone, including admins. Jobs already running finish.

Tap the failover button to turn it OFF.
Tap the alerts button to turn it OFF.
Tap the pause button to turn it ON.

[ 🔑 Scraper key: Auto (now Key 1) ]
[ 🔁 Auto-failover: ON (only when a key is pinned) ]
[ 🔔 Admin alerts: ON ]
[ ⏸️ Pause bot: OFF ]
[ 🧪 Test scraper ]
[ ❌ Close ]
```

| Button | callback_data | What it does |
|:---|:---|:---|
| 🔑 Scraper key | `st:ks`, then `st:k:auto` / `st:k:1` / `st:k:2` / `st:k:3` | Opens the key list (Auto, Key 1–3 with the masked tail `…xxxx` and a status: ok, `exhausted (Nh left)`, `invalid, check env var` or `not configured`). A key that is not configured cannot be selected. A warning appears when failover is OFF and the pinned key is exhausted, invalid or not configured. |
| 🔁 Auto-failover | `st:f:1` / `st:f:0` | Matters only when a key is pinned; Auto always fails over. |
| 🔔 Admin alerts | `st:a:1` / `st:a:0` | OFF mutes the per-key alert only. The "all keys exhausted or invalid" alert is always sent. |
| ⏸️ Pause bot | `st:p:1` / `st:p:0` | See *Pause* below. |
| 🧪 Test scraper | `st:test` | See *Test scraper* below. |
| ❌ Close | `st:x` | Replaces the menu with "Settings closed". |

**How the buttons behave**
- Every button sets an **absolute** value ("set failover to OFF"), never a toggle, so a stale or double-tapped button cannot flip the setting back. Nothing is written when the value does not change.
- Each press does a **strict** read of `botSettings/global` (3 s timeout). If it fails the admin sees "Couldn't read settings, try again" and nothing is written; the menu never falls back to defaults. The scrape flows use a different, fail-open read (see [Scraping Engine](#-scraping-engine--fallback-cascade)).
- Each callback is answered exactly once. An old button, or data the code does not know, answers "Menu outdated, send /settings". Everything is plain text (no `parse_mode`) and keys appear only as `…` plus their last 4 characters.

**Pause**
- ON writes `paused: true` and `pausedAt` together; OFF writes `paused: false` and `pausedAt: null`. Pressing ON when it is already ON writes nothing and keeps the original `pausedAt`.
- While paused, every **new** scrape flow stops before it sends "Scraping…" and before any ScraperAPI, UPCItemDB or direct fetch: standard (LinkedIn), mail preview, website preview and inventory (Excel) messages. The chat gets "⏸️ The bot is paused by an admin. Please try again later." instead, **at most once per 60 s per chat**.
- It applies to everyone, **admins included**. Flows that already started finish.
- Not paused-gated: `/start`, `/settings`, and all buttons (`mc_confirm`, `mc_cancel`, `site_confirm`, `site_cancel`, mode and field buttons), plus the "Please use /start" reply.
- A paused flow writes nothing to Firestore (no `mailPending` / `sitePending`) and raises no "all keys exhausted" alert. It reuses the single settings read the flow already makes, so pausing adds no extra Firestore read per flow.
- If the settings read fails, the flow **fails open** (treated as not paused).

**Test scraper**
- Sends one plain request per configured key, **in parallel**, each with a 15 s timeout: `GET https://api.scraperapi.com/?api_key=<key>&url=https://www.example.com` (only `api_key` and `url`; never the structured Amazon endpoint or `/account`). The target URL is the constant `TEST_TARGET_URL` in [routing/lib/scraperTest.js](routing/lib/scraperTest.js).
- **Global 60 s cooldown**, race-safe: a Firestore transaction (`claimTest`) on `lastTestAt`, the only code that writes that field. Inside the cooldown the press is refused with an alert "Test ran X s ago. Try again in Y s." and nothing runs. With no key configured the press says so and does **not** use up the cooldown. If the cooldown check itself fails (Firestore down) nothing runs.
- The press is answered at once with "Testing..."; the work runs in `waitUntil` and then edits the menu message with one line per key plus a Back button (`st:m`). Failure inside the background work edits the message to "Test failed, try again".
- Result lines (status mapping uses the same `classifyStatus` as the scraper): `Key 1 …a1b2: OK` (HTTP 200 or 404), `exhausted (403)`, `invalid (401)`, `rate limited (429)`, `error (HTTP n)` for any other status, `error or timeout` for a timeout or network error.
- **Report only**: it writes no marks, clears no marks, sends no alerts and touches no usage. A key marked exhausted can therefore show OK here and stay marked until its mark expires or the key works in a real scrape.
- It works while the bot is paused and ignores the `tiers` field.
- Credits: the result message says the test may use up to about 1 credit per key that answered. **This is not confirmed by the ScraperAPI docs**: they state 1 credit for a "normal (flat)" request and that only 200 and 404 responses are charged, but do not say whether `example.com` counts as a normal request.

```mermaid
sequenceDiagram
    autonumber
    participant A as Admin
    participant SM as settingsMenu.js
    participant FS as Firestore botSettings/global
    participant SA as ScraperAPI

    A->>SM: taps 🧪 Test scraper (st:test)
    SM->>SM: admin check, known data, at least one key configured
    SM->>FS: transaction claimTest: write lastTestAt only if 60 s have passed
    alt inside the cooldown
        SM->>A: alert "Test ran X s ago. Try again in Y s."
    else claimed
        SM->>A: toast "Testing..."
        SM->>SA: one request per key, in parallel (15 s timeout each)
        SA-->>SM: status codes
        SM->>A: edit the menu message: one line per key + Back
    end
```

> Verified by the automated test suite (`npm test`, with fake Firestore, Telegram and fetch). Nothing in this README about the settings feature was exercised against live Telegram, Firestore or ScraperAPI by the author of this section.

---

## 🔍 Scraping Engine & Fallback Cascade

Implemented in [routing/lib/scraper.js](routing/lib/scraper.js), the scraper applies the fallback cascade below (ScraperAPI provides the proxy rotation):

```mermaid
flowchart LR
    URL[Product URL] --> S0[Resolve a.co / amzn.to shortlinks<br/>Extract ASIN]
    S0 -->|Amazon + ASIN + SCRAPER_API_KEY| T1[Tier 1: ScraperAPI Structured Amazon API<br/>Direct JSON: name, brand, image, UPC, price]
    T1 -->|Success| RES[Normalized Product Data]
    T1 -->|Failed / Quota / not Amazon| T2[Tier 2: UPCItemDB ASIN lookup<br/>name, brand, UPC, image]
    T2 -->|name + image + UPC found| RES
    T2 -->|Partial / none / Walmart| T3[Tier 3: Page fetch via ScraperAPI, else direct fetch<br/>Retried up to 2 more times when blocked or empty]
    T3 --> P[Tier 4: Parse the HTML<br/>JSON-LD Product, Walmart __NEXT_DATA__, Cheerio DOM selectors]
    P -->|Complete| RES
    P -->|Page still blocked| FB[Last resort: UPCItemDB by ASIN, or name taken from the URL slug]
    FB --> RES
    P -->|Missing UPC| T5[Tier 5: UPCItemDB search by product name<br/>Fuzzy match - the UPC may belong to a different product]
    T5 --> RES
```

### Key Scraper Capabilities:
- **Amazon CDN URL Cleaning**: Uses regular expressions to strip dynamic resizing tokens (e.g., `._AC_SX679_`) from Amazon image URLs, retrieving full-resolution source photography.
- **Shortlink Resolution**: Follows redirects on `a.co` and `amzn.to` links while auto-correcting OCR/transcription typos (e.g., `a.co/d/d` → `a.co/d/0`).
- **Quota Limit Handling**: If ScraperAPI returns 403 (credits exhausted) or 401 (invalid key), the key is marked and the same call is repeated **once** on another usable key when failover allows (see [Key selection and failover](#key-selection-failover-and-admin-alerts)). If the structured API still fails, or no usable key is left, the scraper falls back to the UPCItemDB ASIN lookup, then to a direct fetch (mobile user agent for Amazon), then to DOM parsing.
- **Retail price extraction** (`scrapedPrice`): structured API, then JSON-LD offers, Walmart `__NEXT_DATA__`, Amazon price selectors, meta tags, and finally a `$xx.xx` regex scan of the buy box. Amazon prices above $5,000 are ignored.
- **Result shape**: `{ name, brand, image, upc, asin, scrapedPrice, error }`.
- **Time budget**: one product gets 38 s in total across all retries. The Amazon structured call (which costs credits) runs only once per product, and the generic "blocked page" retry never fires on 401/403. The only repeat after a 401/403 is the single switch to another key described below, and it is skipped when the product has almost no time left.
- **Accurate hosts and UPCs**: only `amazon.com`, `a.co`, `amzn.to` and `walmart.com` links are accepted (parser) and recognised (scraper). A Walmart `sku` is never used as a UPC. A UPC found by product-name search is accepted only if the result's title shares at least 60% of the product's words; otherwise the UPC stays empty ("N/A").

### Key selection, failover and admin alerts

Up to three ScraperAPI keys can be configured: `SCRAPER_API_KEY` (Key 1), `SCRAPER_API_KEY_2` (Key 2), `SCRAPER_API_KEY_3` (Key 3). The logic lives in [routing/lib/scraperKeys.js](routing/lib/scraperKeys.js), the stored state in `botSettings/global` ([routing/lib/settingsStore.js](routing/lib/settingsStore.js)).

- **One decision per flow.** Every scrape flow (standard, mail preview, website preview, inventory) creates one *key session*: a single read of `botSettings/global` (1.5 s timeout, **fail-open**: on any error the defaults are used), then the key is resolved once and shared by all products of that flow. A settings change applies from the next flow. The "Scraping…" message waits for that read.
- **Which key** (`keyMode` and `failover` from `/settings`; a key is *usable* when it is configured and has no exhausted mark younger than 6 h):

  | Mode | Behaviour |
  |:---|:---|
  | **Auto** (default) | The lowest-numbered usable key. Auto always fails over; the failover setting is ignored. |
  | **Pinned**, failover ON | The pinned key if usable, otherwise the lowest *other* usable key. |
  | **Pinned**, failover OFF | Always the pinned key, even if it carries an exhausted mark. If the pinned key is not configured: no ScraperAPI call at all. |
  | No usable key | ScraperAPI is skipped and the fallback tiers run (UPCItemDB, direct fetch). |

- **What each HTTP status means for the key** (`classifyStatus`):
  - **403** = credits exhausted for the month. The key gets an exhausted mark (`exhaustedAt`, `lastError: "403"`).
  - **401** = invalid key. The key is marked too (`lastError: "401"`; the menu shows it as invalid, "check env var").
  - **429** = too many simultaneous requests. It is a concurrency limit, **not quota**: it never marks a key, never switches and never alerts. The same holds for 5xx, timeouts and network errors.
- **Marks last 6 hours** (`EXHAUSTED_TTL_MS`). After that Auto tries the key again. A marked key that later answers 2xx has its mark cleared (`lastOkAt` is set). A fresh mark is never rewritten, so repeated 403s do not extend it. Both 403 and 401 marks use the same 6 h expiry.
- **Failover.** After a 403/401 the flow moves to the lowest usable other key (when failover applies). Each product repeats the rejected call **once** on the new key, never on the same key twice; other products of the flow go straight to the new key. With failover OFF and a pinned key the call is not repeated.
- **Admin alerts** go to the private chat of every ID in `ADMIN_USER_IDS` (plain text, masked keys only):
  - a per-key alert ("Key N …xxxx exhausted / invalid, switched to Key M …yyyy"), at most **once per hour**, muted by *Admin alerts: OFF*;
  - a critical alert ("All ScraperAPI keys are exhausted or invalid, using fallback tiers"), at most **once per hour**, **never muted**.

  The hourly limit is enforced across Vercel instances by a Firestore transaction on `lastAlertAt` / `lastCriticalAlertAt`. An admin who never started the bot cannot be messaged; that is logged and ignored. With `ADMIN_USER_IDS` empty no alert is sent.
- **Never blocks a scrape.** Marks and alerts run in the background and are awaited in the flow's `finally`; a failure there is logged (with keys redacted) and swallowed. No log line, alert, menu or stored document contains a full key.

---

## 🖼️ Image Processing Engine (Sharp)

Implemented in [routing/lib/image.js](routing/lib/image.js):

- **500×500 Square Canvas**: Standardizes product photos from Amazon and Walmart into high-resolution uniform squares.
- **Pure White Background (`#FFFFFF`)**: Automatically converts transparent WebP and PNG backgrounds to crisp white.
- **Aspect Ratio Integrity**: Uses `fit: "inside"` and `composite({ gravity: "center" })` so images are never distorted, squashed, or cut off.
- **Native Scale Protection**: Images smaller than 500px are centered without upscaling, preventing blurriness and pixelation.
- **Parallel Pre-computation**: Images are processed concurrently in memory as buffers (`product._sq`) before messages are dispatched to Telegram.

---

## 🗄️ Database Schema (Firestore)

> **Cleanup**: `processedUpdates` markers are purged automatically (about 2% of requests delete those older than 24 h); you can also add a Firestore TTL policy on `expireAt`. `mailPending` and `sitePending` both expire after 30 minutes. Pending documents are deleted after a successful draft/publish or on Cancel. `mailPending` also stores a `previewId`.

| Collection | Document ID | Key Fields | Description |
|:---|:---|:---|:---|
| `processedUpdates` | `String(update_id)` | `ts: Number` | Webhook deduplication record. Ensures Telegram's 5s retry loop never double-processes an event. |
| `userModes` | `String(chat_id)` | `mode: String`<br/>`fields: Object`<br/>`pendingMode: String`<br/>`pendingFields: Object` | Persists operator preferences for active mode (mail, linkedin, website) and enabled fields. |
| `mailPending` | `String(chat_id)` | `products: Array`<br/>`fields: Array`<br/>`processing: Boolean`<br/>`processingAt: Number`<br/>`createdAt: Number` | Staged product dataset waiting for Mailchimp confirmation. Locked with Firestore transactions. |
| `sitePending` | `String(chat_id)` | `products: Array`<br/>`categoryId: Number\|null`<br/>`categories: Array`<br/>`processing: Boolean`<br/>`processingAt: Number`<br/>`createdAt: Number` | Staged product dataset waiting for Website publish confirmation. Same transaction-lock pattern as `mailPending`. |
| `botSettings` | `global` (the only document) | `keyMode: "auto"\|"1"\|"2"\|"3"`<br/>`failover: Boolean`<br/>`paused: Boolean`<br/>`pausedAt: Number\|null`<br/>`alertsOn: Boolean`<br/>`keys: { "1"\|"2"\|"3": { exhaustedAt: Number\|null, lastError: "403"\|"401"\|null, lastOkAt: Number\|null } }`<br/>`lastAlertAt`, `lastCriticalAlertAt`, `lastTestAt: Number\|null`<br/>`updatedBy`, `updatedAt` | Admin settings and key state (see below). Timestamps are milliseconds. **Never contains a key value.** |

**`botSettings/global` in detail**

| Field | Default (document missing) | Written by |
|:---|:---|:---|
| `keyMode` | `"auto"` | `/settings` → 🔑 Scraper key |
| `failover` | `true` | `/settings` → 🔁 Auto-failover |
| `alertsOn` | `true` | `/settings` → 🔔 Admin alerts |
| `paused`, `pausedAt` | `false`, `null` | `/settings` → ⏸️ Pause bot, always as a pair: `{paused:true, pausedAt:<ms>}` or `{paused:false, pausedAt:null}` |
| `keys.N.exhaustedAt`, `keys.N.lastError` | `null` | the scrape flows, on a ScraperAPI 403 (`"403"`) or 401 (`"401"`); a mark counts for 6 h |
| `keys.N.lastOkAt` | `null` | the scrape flows, when a marked key works again (the mark is cleared at the same time) |
| `lastAlertAt`, `lastCriticalAlertAt` | `null` | a transaction that claims the hourly alert slot |
| `lastTestAt` | `null` | a transaction (`claimTest`) for the Test scraper cooldown; no other code writes it |
| `updatedBy`, `updatedAt` | `null` | `/settings` presses that change a value (the admin's user ID and the time) |

- **Reads:** each scrape flow reads the document once (1.5 s timeout, fail-open: on any error the defaults apply). Every `/settings` button except Close and Test scraper reads it strictly (3 s timeout; on failure nothing is shown or written). Test scraper reads nothing: its only Firestore access is the cooldown transaction.
- **Writes** are always merge-sets (or transactions), never `update()`, so a missing document is created on the first write. The menu's `saveSettings` accepts only `keyMode`, `failover`, `alertsOn` and the pause pair; it cannot write marks, the alert or test timestamps, `tiers` or any key.
- **Never any key value:** the schema has no field for one; keys exist only in environment variables and appear elsewhere as `…` plus the last 4 characters.
- **Deleting the document restores every default** (Auto, failover ON, alerts ON, not paused, no marks, no cooldown). It also forgets all exhausted marks. The next write from `/settings` or a scrape creates it again.
- **A stuck pause:** if nobody can open `/settings`, open `botSettings/global` in the Firestore console and set `paused` to `false` (and `pausedAt` to `null` for tidiness; the banner and the gate look at `paused` only). The next scrape flow picks it up; there is no cache.
- **`tiers`:** the code defines a `tiers` object (`structured`, `upcitemdb`, `scraperPage`, `direct`) in the defaults and copies it into each key session, but **nothing enforces it and no menu button writes it** (see [Known Issues](#-known-issues--open-work)). Do not expect a `tiers` field to exist in the stored document.

---

## 📁 Repository File Map

```
Telegram-bot-vercel/
├── api/
│   └── webhook.js             # Vercel entrypoint: Webhook validation, allow-list, deduplication, router (/start, /settings, buttons, scrape flows)
├── routing/
│   ├── lib/
│   │   ├── alerts.js          # ADMIN_USER_IDS parsing (fails closed), isAdmin(), sendToAdmins() for key alerts
│   │   ├── callbacks.js       # Inline keyboard callback router (mode, fields, mailchimp, website; st: buttons go to settingsMenu.js first)
│   │   ├── env.js             # Local environment variable loader fallback
│   │   ├── firebase.js        # Firebase Admin SDK & Firestore database client
│   │   ├── format.js          # Channel-specific message formatting (Mail, LinkedIn, Website)
│   │   ├── image.js           # Sharp 500x500 white-canvas normalization engine
│   │   ├── inventory.js       # Wholesale lot detection & ExcelJS workbook generator
│   │   ├── mailchimp.js       # Mailchimp API v3 client (replicate, create draft, send test)
│   │   ├── mailchimpFlow.js   # 2-step preview and draft generation orchestrator
│   │   ├── mailchimpTemplate.js# Product card HTML generator & master template injector
│   │   ├── parser.js          # Extraction of URLs, prices, quantities, dates from text
│   │   ├── pauseGate.js       # Pause notice text + in-memory 60 s per-chat throttle (no Firestore, no dependencies)
│   │   ├── scraper.js         # 5-tier multi-source e-commerce scraping engine
│   │   ├── scraperKeys.js     # ScraperAPI keys: loading, masking/redaction, status classification, key resolution, per-flow key session (marks, failover, alerts)
│   │   ├── scraperTest.js     # /settings → Test scraper: one plain request per key, status mapping, results text (report only)
│   │   ├── settingsMenu.js    # /settings command + st: buttons: rendering, admin checks, absolute actions, pause, test
│   │   ├── settingsStore.js   # botSettings/global: defaults, fail-open and strict reads, saveSettings, marks, claimAlert, claimTest
│   │   ├── telegram.js        # Telegram Bot API wrapper (messages, photos, documents)
│   │   └── website.js         # Publish-to-Website flow (Flow 6) — categories + publish
│   └── templates/
│       ├── master.html        # Responsive Master HTML Email Template for Mailchimp
│       ├── master.css         # Master email stylesheet
│       └── master.js          # Template asset helper
├── tests/                     # node:test suite (npm test): fake Firestore/Telegram/fetch helpers + tests for key sessions, failover, alerts, settings menu, pause and test scraper
├── scripts/
│   └── setup-webhook.js       # CLI: verify bot token, show webhook status, register webhook (--force)
├── public/
│   └── index.html             # Operational status health check page
├── package.json               # Dependencies & scripts
├── vercel.json                # Vercel deployment configuration (60 s maxDuration; bundles routing/templates/**)
└── README.md                  # This file: overview, flows, setup, known issues
```

---

## 🔑 Environment Configuration

| Variable | Required | Description |
|:---|:---:|:---|
| `BOT_TOKEN` | **Yes** | Telegram Bot API token from `@BotFather`. |
| `FIREBASE_PROJECT_ID` | **Yes** | Google Cloud / Firebase project identifier. |
| `FIREBASE_CLIENT_EMAIL` | **Yes** | Firebase service account client email address. |
| `FIREBASE_PRIVATE_KEY` | **Yes** | Firebase service account private key (with `\n` line breaks). |
| `SCRAPER_API_KEY` | **Yes** | ScraperAPI key for proxy rotation and structured product data. This is **Key 1**. |
| `SCRAPER_API_KEY_2`, `SCRAPER_API_KEY_3` | Optional | Extra ScraperAPI keys (**Key 2** and **Key 3**) for failover when one runs out of credits; managed from `/settings`. Empty values are ignored. If only `SCRAPER_API_KEY_2` is set it is still used. They are not shown by the health check. |
| `ADMIN_USER_IDS` | Optional (needed for `/settings` and alerts) | Comma-separated **numeric Telegram user IDs** of the admins, e.g. `123456789,987654321`. Entries that are not 1–15 digits are dropped silently. **Empty or unset = nobody is an admin (fails closed).** The admin's private chat must also be listed in `ALLOWED_CHAT_IDS`, otherwise the bot ignores their messages, `/settings` included. Alerts are sent to each admin's private chat, so each admin must have started the bot. |
| `MAILCHIMP_API_KEY` | Optional | Mailchimp API v3 key (e.g. `md5hash-us11`). Required for Mail mode. |
| `MAILCHIMP_MASTER_CAMPAIGN_ID` | Optional | ID of the campaign to clone for audience and tracking settings. |
| `MAILCHIMP_TEST_EMAILS` | Optional | Comma-separated email addresses to receive draft test broadcasts. |
| `ALLOWED_CHAT_IDS` | **Yes** | Comma-separated Telegram Chat IDs allowed to use the bot. **If empty, the bot refuses every chat.** Set it before deploying. |
| `TELEGRAM_WEBHOOK_SECRET` | Recommended | Shared secret token passed in `x-telegram-bot-api-secret-token`. `scripts/setup-webhook.js` registers it as `secret_token` for you (run with `--force` after setting it). |
| `SITE_URL` | Optional | Laravel site base URL. Required to enable Publish to Website. |
| `SITE_API_SECRET` | Optional | `x-api-key` header for the Laravel Bot API. Required with `SITE_URL`. |
| `MAILCHIMP_LIST_ID`, `MAILCHIMP_FROM_NAME`, `MAILCHIMP_REPLY_TO` | Optional | Only used when `MAILCHIMP_MASTER_CAMPAIGN_ID` is not set (drafts are then created from scratch). |
| `MAILCHIMP_MASTER_TEMPLATE_ID` | Unused | Legacy; read only by a helper function that nothing calls. |
| `WEBHOOK_URL` | Optional | Used only by `scripts/setup-webhook.js` to override its built-in default URL. |

---

## 🚀 Setup & Deployment

**Tech stack:** Node.js 18+ (global `fetch`, `FormData`, `AbortSignal.timeout`), Vercel Serverless + `@vercel/functions` (`waitUntil`), Firebase Firestore (`firebase-admin`), `cheerio`, `sharp`, `exceljs`, ScraperAPI, UPCItemDB, Mailchimp Marketing API v3, `node-fetch` + `form-data` for Telegram uploads.

### 1. Local setup
```bash
git clone https://github.com/Ajaylakhara/Telegram-bot-vercel.git
cd Telegram-bot-vercel
npm install
# create .env with BOT_TOKEN, FIREBASE_*, SCRAPER_API_KEY, ALLOWED_CHAT_IDS, ... (see the table above)
# optional: SCRAPER_API_KEY_2, SCRAPER_API_KEY_3, ADMIN_USER_IDS for the /settings menu
npm test                            # node --test tests/*.test.js (no network, no real keys)
```

### 2. Local webhook testing (optional)
```bash
npx vercel dev                      # local dev server
ngrok http 3000                     # expose it
curl -F "url=https://<subdomain>.ngrok-free.app/api/webhook" \
     https://api.telegram.org/bot<BOT_TOKEN>/setWebhook
```

### 3. Deploy to Vercel
1. Add every environment variable in **Vercel → Project Settings → Environment Variables**. **Set `ALLOWED_CHAT_IDS` first**, or the bot refuses every chat.
2. `vercel --prod`
3. Register the webhook (also sends `TELEGRAM_WEBHOOK_SECRET` as `secret_token`):
   ```bash
   node scripts/setup-webhook.js --force
   ```
   or manually:
   ```bash
   curl -F "url=https://your-app.vercel.app/api/webhook" \
        -F "secret_token=YOUR_TELEGRAM_WEBHOOK_SECRET" \
        https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook
   ```
4. **Health check:** a plain GET on `https://your-app.vercel.app/api/webhook` returns a JSON report (`status: "healthy"`, env flags, `firebase: "ready"`). The root page only shows "Bot is running".
5. Send `/start` to the bot, pick a mode, press ✔️ Done, then send product links.
6. Optional: set `ADMIN_USER_IDS`, then send `/settings` in a private chat with the bot (see [Flow 7](#flow-7-settings-admin-menu)).

---

## 📝 Input Format Examples

### Mail / LinkedIn / Website modes
Send one or more links, each followed by its own price / units / expiry / FOB, or a shared price and units at the end:

```text
https://www.amazon.com/dp/B08N5WRWNW
$15.50
1200 Units
Exp: 08/2027
FOB: CA

https://www.walmart.com/ip/123456789
$8.25
500 Units
```

```text
https://www.amazon.com/dp/B07XYZ1234
https://www.amazon.com/dp/B08ABC5678
$12.00
500 Units
```

Typical caption (Website style):
```text
Name: Apple AirPods Pro (2nd Generation)
Price: $15.50
Units: 1,200
Exp: 08/2027
FOB: CA
UPC: 194253397168
Link: https://www.amazon.com/dp/B08N5WRWNW
[500x500 product image]
```

### Wholesale / inventory deal (Excel)
Detected automatically when the text has `Retail value $X` **and** `Asking price $Y`, or 2+ product links **and** `Asking Price - $X` (write the retail value without a colon):

```text
Closeout Inventory Deal:
https://www.amazon.com/dp/B08N5WRWNW 1000 Units
https://www.amazon.com/dp/B07XYZ1234 500 Units

Retail value $45,000
Asking price $12,500
```
Result: `inventory_deal.xlsx` plus a summary message:
```text
📦 Inventory Deal Summary
🔢 Total Units: 1,500
💰 Calculated Retail Value: $45,000.00
📊 Stated Retail: $45,000.00
🏷️ Asking Price: $12,500.00
💸 Discount: 72.2% off stated retail
```

---

## 📧 Mailchimp Design Notes

The Mailchimp feature was planned in detail before it was built; these are the decisions that still matter:

- **Create-only.** Drafts are made by replicating `MAILCHIMP_MASTER_CAMPAIGN_ID`, replacing its content, setting subject/title, and sending a *test* email. The `send` action is never called.
- **Master template lives in the repo** (`routing/templates/master.html`, static), because Mailchimp's `default-content` endpoint returns editable `mc:edit` sections, not a full HTML document. If the template is edited in Mailchimp, copy the HTML back into the repo manually. `loadMasterHtml()` inlines the CSS at send time.
- **Optional fields use section markers** (`<!-- SECTION_X_START --> … <!-- SECTION_X_END -->`). A field that is missing or switched off has its whole section removed; nothing is shown as a fabricated default (no default Condition, MOQ is omitted when absent).
- **Safe injection:** all `.replace()` calls use function replacers (so `$` in prices is safe), URLs go through `escHtml(safeUrl(url))`, and Mailchimp merge tags in scraped text (`*|…|*`) are neutralised.
- **Partial failure policy:** a product that fails to scrape is skipped and the rest continue; if all fail, no draft is created and the user is told.
- **Compliance:** the master footer must keep `*|UNSUB|*` and the physical address.
- **Env fallback:** without `MAILCHIMP_MASTER_CAMPAIGN_ID`, drafts are created from scratch using `MAILCHIMP_LIST_ID`, `MAILCHIMP_FROM_NAME`, `MAILCHIMP_REPLY_TO`.

---

## 🐞 Known Issues & Open Work

Found by reading the code (nothing was run against live Telegram, Firestore, Mailchimp or ScraperAPI).

### Fixed (B-01 … B-13)

| ID | Problem → fix |
|---|---|
| B-01 | LinkedIn/fallback flow blocked the webhook → now `standardProductFlow` inside `waitUntil`. |
| B-02 | Markdown in the website category summary broke the message → plain text, with a re-send fallback. |
| B-03 | Bot was open to anyone by default → allow-list fails closed (also covers `/start`), webhook `secret_token` registered by `setup-webhook.js`, parser accepts only amazon.com / a.co / amzn.to / walmart.com. |
| B-04 | Racy, ever-growing dedup → Firestore `create()` (atomic), processed anyway if Firestore fails, old markers purged. |
| B-05 | Inline sequential draft creation → `waitUntil`, progress saved per draft, 40 s budget, re-press to continue without duplicates. |
| B-06 | Walmart SKU stored as UPC / fuzzy UPC guesses → SKU never used; name-search UPC needs ≥60% title overlap. |
| B-07 | "None" behaved like "All" → Done refused with nothing selected. |
| B-08 | Double ✔️ Done threw → ignored when nothing is pending. |
| B-09 | Old Mailchimp buttons acted on newest data → `mc_confirm:<previewId>`, 30-min expiry. |
| B-10 | Dead "reply with the value" hint → now says to resend links with price and units. |
| B-11 | Email template referenced `master.css` / `master.js` → CSS inlined, script removed. |
| B-12 | Scrape budget above the function limit → 38 s per product total, structured call runs once, no retry on 401/403. |
| B-13 | `includes("a.co")` matched other sites → exact hostname matching. |

### Open

**Image delivery in Website mode (not yet fixed).** In `sendProductReply` ([api/webhook.js](api/webhook.js)), if `sendPhoto` with a caption fails (most often Telegram's 1,024-character caption limit on long titles or long URLs, error `MEDIA_CAPTION_TOO_LONG`), the code silently falls back to a text-only message and the photo is lost. Planned fix:
1. Check Vercel logs for `[send] sendPhoto` / `sendPhotoBuffer` to confirm the actual error.
2. On failure, retry the photo **alone** (no caption), then send the full text as a separate message; fall back to text-only only if the photo-only send also fails.
3. Log the Telegram error code, caption length and whether the buffer or raw URL was used (in `routing/lib/telegram.js`).

Test cases: short title (one message with photo + caption), long title/URL (photo, then text), special characters in the name, unreachable image URL, Image field disabled, Walmart link.

**Low-severity items**
- **B-14** Inventory regex: `Retail value: $X` (with a colon) is not recognised ([inventory.js](routing/lib/inventory.js)). Allow `[-–:]?`.
- **B-15** Website status: `status: "active"` is sent but the bot says "Created as draft"; confirm against the Laravel API. Fields `quntity` / `minimum_quntity` look like typos; confirm they match the API.
- **B-16** Website retry data: failed products still carry their `_sq` image Buffer when saved to Firestore (may exceed 1 MB, error swallowed, retry could republish successes). Strip `_sq` first. `allMissingRequired` and `categories` are unused variables.
- **B-17** Smaller items:
  - `package.json` `"main": "Api/webhook.js"` has the wrong case; there is no `engines` field (Node 18+ needed).
  - `telegram.js` ignores HTTP 429 `retry_after`; `editMessageText` / `editMessageReplyMarkup` swallow API errors.
  - The public health endpoint reveals which env vars are configured.
  - `/start <payload>` is not matched.
  - `parser.js` URL pattern `\S+` keeps a trailing `)` or `,`.
  - The "Use same category for all" button is a no-op; only leaf categories can be assigned.
  - Mail: if a replicate succeeds but a later call fails, an orphan "Copy of…" draft is left in Mailchimp.
  - UPCItemDB trial endpoints have a low per-IP daily limit and fail silently on Vercel's shared IPs.
  - `.gitignore` ignores every `*.json` except three named files; new JSON files will not be committed.
  - `setup-webhook.js` hard-codes `telegram-product-bot-ecru.vercel.app` as the default URL (override with `WEBHOOK_URL`).
  - `master.html` has no rows for FOB / MOQ / Condition.
**Settings feature (`/settings`, key failover, pause, test)**
- **Callback queries without a `message` skip the allow-list check** (pre-existing). In `api/webhook.js` the chat ID is read from `callback_query.message.chat.id`; when a callback has no `message` the ID is undefined and the `ALLOWED_CHAT_IDS` check is skipped. What the code then does: `st:` buttons still require the sender to be an admin and answer "Menu outdated" because there is no message to edit; every other button gets the generic answer and returns because there is no chat ID. Whether Telegram ever sends such a callback to this bot was not verified.
- **The pause notice throttle is per instance.** The "paused" notice (once per 60 s per chat) is remembered in a plain in-memory map in `pauseGate.js` (capped at 500 chats). A cold start or a second Vercel instance forgets it, so a chat can occasionally get a second notice inside 60 s. The pause itself is stored in Firestore and is not affected.
- **Usage and tiers are not implemented.** There is no per-key usage counter or "usage" menu. `botSettings/global` has a `tiers` default and each key session carries it, but no code reads it to switch scraping tiers on or off and no menu button writes it.
- **Pause takes effect for the next flow only.** Flows already running finish. A settings read failure counts as not paused (fail-open).
- **Test scraper credit cost is unconfirmed.** The ScraperAPI docs say a "normal (flat)" request costs 1 credit and only 200/404 responses are charged, but they do not say whether the test target (`https://www.example.com`) counts as normal. The docs also do not document what `/account` returns for a bad key, which is why the test does not use it.
- **Marks are not cleared by the test.** A key marked exhausted for 6 h can show OK in the test and stay skipped by Auto until the mark expires, the key succeeds in a real scrape, the mark is edited in Firestore, or the document is deleted.
- **Alerts reach only admins who started the bot.** `sendToAdmins` logs and ignores a failed delivery.
- **The health check does not report `SCRAPER_API_KEY_2`, `SCRAPER_API_KEY_3` or `ADMIN_USER_IDS`.**
- **Code comment out of date:** the header of `routing/lib/scraperKeys.js` still says `paused` is "NOT enforced". It is enforced in the four scrape flows (`standardProductFlow`, `mailPreviewFlow`, `websitePreviewFlow`, `handleInventoryMessage`); only `tiers` is not. (README-only task: the comment was left unchanged.)
- **Not exercised live.** All of the above is covered by `npm test` against fakes; behaviour against real Telegram, Firestore and ScraperAPI is not verified by this document.
- **Legacy Firestore guard (optional):** a saved empty `fields.website` array `[]` is truthy and is kept as "no fields". A length guard would override users who deliberately deselected everything, so it was left out on purpose.

---

## 🔧 Troubleshooting

| Symptom | Cause & fix |
|:---|:---|
| Bot ignores every chat | `ALLOWED_CHAT_IDS` is empty or missing the chat. The chat receives its own ID once; add it in Vercel and redeploy. |
| Every update returns 401 | `TELEGRAM_WEBHOOK_SECRET` is set but the webhook was registered without it. Run `node scripts/setup-webhook.js --force`. |
| Duplicate messages | Telegram retries slow webhooks. The bot answers 200 immediately (`waitUntil`) and dedups through `processedUpdates`; if it still happens, check Firestore in the health check. |
| UPC shows "N/A" | Amazon often omits UPCs. The scraper tries the structured API, JSON-LD, then UPCItemDB (ASIN, then name search with a 60% title-match guard). "N/A" is intentional when nothing trustworthy is found. |
| Walmart returns no data | Anti-bot blocking. Requests go through ScraperAPI and the bot reads `__NEXT_DATA__`; check ScraperAPI quota (403 means exhausted; `/settings` → 🧪 Test scraper shows which key answers). |
| Product photo missing in Website mode | See *Image delivery in Website mode* under Known Issues. |
| Mailchimp button says expired | Previews expire after 30 minutes; resend the links. |
| Some Mailchimp drafts missing | Press **✅ Create Mailchimp Draft** again; only the unfinished products are retried. |
| `/settings` is ignored | Work through the cases in order. **No reply at all:** the chat is not in `ALLOWED_CHAT_IDS` (the allow-list runs first and strangers get no reply; the admin's *private* chat must be listed too), or the webhook is not receiving updates (see "Every update returns 401"). **"/settings is for admins only" (with your numeric ID):** add that ID to `ADMIN_USER_IDS` in Vercel and redeploy. **"/settings is switched off":** `ADMIN_USER_IDS` is empty or has no valid numeric ID. **"Open /settings in a private chat with me.":** you sent it in a group. **"Couldn't read settings, try again":** the strict settings read failed or did not answer within 3 s. The command must start the message (`/settings` or `/settings@YourBot`). Old menu buttons answer "Menu outdated, send /settings". |
| All scrapes fall back to UPCItemDB | ScraperAPI is being skipped or failing. Check in order: (1) `/settings`: "Scraper key: … (now none, using fallback tiers)" means no usable key; the key list shows `exhausted (Nh left)`, `invalid, check env var` or `not configured` per key. (2) Credits ran out (403): marks last 6 h and Auto retries after that; add credits or a second key (`SCRAPER_API_KEY_2`). (3) Key typed wrong (401): fix the env var and redeploy. (4) A key is pinned with failover OFF and it is not configured. (5) No `SCRAPER_API_KEY*` is set. Press 🧪 Test scraper for a live status per key. To force a retry before the 6 h are over, edit `keys.N.exhaustedAt` to `null` in `botSettings/global`, or delete the document (all settings return to defaults). The Vercel log line `[keys] No ScraperAPI key in use | … (reason)` names the cause. |
| Bot says it is paused | The reply "⏸️ The bot is paused by an admin. Please try again later." means `botSettings/global.paused` is `true`. An admin presses `/settings` → **⏸️ Pause bot: ON** (the menu starts with "⏸️ BOT IS PAUSED since …") to resume. If no admin can reach `/settings`, set `paused` to `false` in the Firestore console. It applies from the next message; `/start`, `/settings` and the buttons keep working while paused. The notice is sent at most once per minute per chat, so repeated messages may get no answer. |
