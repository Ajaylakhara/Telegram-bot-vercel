"use strict";
// The /settings menu (Step 5): scraper key (Auto / 1 / 2 / 3), auto-failover ON/OFF, Close.
//
// Rules this file enforces:
//   * Only ADMIN_USER_IDS may use it. The check runs on EVERY command and EVERY button press,
//     against the id of the person who pressed (callback_query.from.id), never the chat.
//   * The menu is rendered from a STRICT fresh read of botSettings/global. If that read fails
//     or times out nothing is shown and nothing is written (the fail-open getSettings used by
//     scrapes is deliberately NOT used here).
//   * Writes: keyMode, failover, updatedBy, updatedAt only, through the store (merge set).
//     Never marks, never userModes.
//   * Every button action is ABSOLUTE ("set failover to 0"), never a toggle, so a stale or
//     double-pressed button cannot flip the setting back.
//   * Plain text everywhere (no parse_mode). Keys appear only as "…" + last 4 characters.
//
// callback_data (all far below Telegram's 64-byte limit):
//   st:m  main menu     st:ks  key submenu     st:k:auto|1|2|3  choose key
//   st:f:1|0  failover ON|OFF                  st:a:1|0  admin alerts ON|OFF
//   st:p:1|0  pause the bot ON|OFF             st:x  close
//   st:test   test every configured key once (report only, 60 s cooldown, see scraperTest.js)

const { isAdmin, parseAdminIds } = require("./alerts");
const {
  KEY_ENV_NAMES,
  EXHAUSTED_TTL_MS,
  loadKeys,
  maskKey,
  isExhausted,
  resolveKey,
  redactKeys,
} = require("./scraperKeys");
const { getSettingsStrict, createFirestoreStore, TEST_INTERVAL_MS } = require("./settingsStore");
const { runKeyTests, renderTestResults, renderTestFailed, TEST_TIMEOUT_MS } = require("./scraperTest");

const KEY_SLOTS = ["1", "2", "3"];
const MSG_OUTDATED = "Menu outdated, send /settings";
const MSG_READ_FAILED = "Couldn't read settings, try again";
const MSG_SAVE_FAILED = "Couldn't save the setting, try again";
const MSG_GROUP = "Open /settings in a private chat with me.";
const MSG_TEST_START_FAILED = "Couldn't start the test, try again";
const MSG_TEST_STARTED = "Testing...";
const MSG_TEST_NO_KEYS = "No ScraperAPI key is configured. Set SCRAPER_API_KEY in Vercel.";

// ---------------------------------------------------------------------------------------
// Command + callback data
// ---------------------------------------------------------------------------------------

/** "/settings", "/settings@MyBot", optionally followed by words. Not "/settingsfoo". */
function isSettingsCommand(text) {
  return typeof text === "string" && /^\/settings(@\w+)?(\s|$)/i.test(text.trim());
}

/** Exact matches only. Anything else (old buttons, hand-made data) returns null. */
function parseCallback(data) {
  if (typeof data !== "string") return null;
  if (data === "st:m") return { action: "main" };
  if (data === "st:ks") return { action: "keys" };
  if (data === "st:x") return { action: "close" };
  if (data === "st:test") return { action: "test" };
  let m = /^st:k:(auto|1|2|3)$/.exec(data);
  if (m) return { action: "key", value: m[1] };
  m = /^st:f:([01])$/.exec(data);
  if (m) return { action: "failover", value: m[1] === "1" };
  m = /^st:a:([01])$/.exec(data);
  if (m) return { action: "alerts", value: m[1] === "1" };
  m = /^st:p:([01])$/.exec(data);
  if (m) return { action: "pause", value: m[1] === "1" };
  return null;
}

// ---------------------------------------------------------------------------------------
// Rendering (pure: settings + configured keys + clock in, text + keyboard out)
// ---------------------------------------------------------------------------------------

/** What one slot looks like right now. */
function slotStatus(id, configured, settings, now) {
  const entry = configured.find((k) => k.id === id);
  if (!entry) return { kind: "not-configured", text: "not configured", entry: null };
  if (isExhausted(settings, id, now)) {
    const mark = (settings.keys && settings.keys[String(id)]) || {};
    if (mark.lastError === "401") return { kind: "invalid", text: "invalid, check env var", entry };
    const left = EXHAUSTED_TTL_MS - (now - mark.exhaustedAt);
    const hours = Math.max(1, Math.ceil(left / 3600000));
    return { kind: "exhausted", text: `exhausted (${hours}h left)`, entry };
  }
  return { kind: "ok", text: "ok", entry };
}

/** "Auto (now Key 1)" / "Key 2" / "Key 2 (now Key 1)" / "Auto (now none, using fallback tiers)". */
function scraperKeyLine(settings, configured, now) {
  const { entry, reason } = resolveKey(configured, settings, now);
  const nowText = entry
    ? `Key ${entry.id}`
    : reason === "no-keys-configured"
      ? "none, no key configured"
      : "none, using fallback tiers";
  if (settings.keyMode === "auto") return `Auto (now ${nowText})`;
  const pinned = `Key ${settings.keyMode}`;
  return pinned === nowText ? pinned : `${pinned} (now ${nowText})`;
}

/**
 * Warnings about a setup that cannot work. PURE: settings + configured keys + clock in, a list
 * out. A warning exists ONLY when failover is OFF and a key is PINNED (not Auto) and that key
 * is either not configured, marked exhausted, or marked invalid. With failover ON the flow
 * moves to another key, and Auto never pins, so neither can strand the bot on a dead key.
 *
 * Each item: { kind: "not-configured"|"exhausted"|"invalid", id, text, toast }.
 * `text` is for the menus, `toast` (under 200 characters) for the answer after pinning.
 */
function keyWarnings(settings, configured, now = Date.now()) {
  if (!settings || settings.failover !== false) return [];
  if (!KEY_SLOTS.includes(settings.keyMode)) return []; // "auto" (or anything unknown) is not pinned
  const id = Number(settings.keyMode);
  const st = slotStatus(id, configured, settings, now);
  const fallback = "the fallback tiers will be used";
  if (st.kind === "not-configured") {
    return [{
      kind: st.kind,
      id,
      text: `⚠️ Warning: Key ${id} is pinned but not configured (set ${KEY_ENV_NAMES[id - 1]}) and failover is OFF. No ScraperAPI call will be made and ${fallback}.`,
      toast: `⚠️ Key ${id} is not configured and failover is OFF: no ScraperAPI call will be made, ${fallback}.`,
    }];
  }
  if (st.kind === "exhausted" || st.kind === "invalid") {
    const what = st.kind === "invalid" ? `invalid (check ${KEY_ENV_NAMES[id - 1]})` : st.text;
    return [{
      kind: st.kind,
      id,
      text: `⚠️ Warning: Key ${id} ${maskKey(st.entry.key)} is pinned and ${what}, and failover is OFF. All ScraperAPI calls will fail and ${fallback}.`,
      toast: `⚠️ Key ${id} is ${st.kind} and failover is OFF: all ScraperAPI calls will fail, ${fallback}.`,
    }];
  }
  return [];
}

/** "2026-12-17 14:05:09" from ms (UTC), or null when the time is unknown. */
function formatUtc(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function renderMain(settings, env = process.env, now = Date.now()) {
  const configured = loadKeys(env);
  const keyLine = scraperKeyLine(settings, configured, now);
  const on = settings.failover === true;
  const alertsOn = settings.alertsOn !== false;
  const paused = settings.paused === true;
  const since = formatUtc(settings.pausedAt);
  const warnings = keyWarnings(settings, configured, now).map((w) => w.text);
  const text = [
    // Loud banner, first line, ONLY while paused. A hand-edited "paused" without a time still shows it.
    ...(paused ? [`⏸️ BOT IS PAUSED ${since ? `since ${since} (UTC)` : "(since time unknown)"}`, ""] : []),
    "⚙️ Settings",
    "",
    `Scraper key: ${keyLine}`,
    `Auto-failover: ${on ? "ON" : "OFF"}`,
    "Failover only matters when a key is pinned (Auto always fails over).",
    `Admin alerts: ${alertsOn ? "ON" : "OFF"}`,
    'OFF mutes per-key alerts only. The "all keys exhausted" alert is always sent.',
    `Pause bot: ${paused ? "ON" : "OFF"}`,
    "Pausing stops all new scraping for everyone, including admins. Jobs already running finish.",
    ...(warnings.length ? ["", ...warnings] : []),
    "",
    `Tap the failover button to turn it ${on ? "OFF" : "ON"}.`,
    `Tap the alerts button to turn it ${alertsOn ? "OFF" : "ON"}.`,
    `Tap the pause button to turn it ${paused ? "OFF" : "ON"}.`,
  ].join("\n");
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [{ text: `🔑 Scraper key: ${keyLine}`, callback_data: "st:ks" }],
        [{ text: `🔁 Auto-failover: ${on ? "ON" : "OFF"} (only when a key is pinned)`, callback_data: on ? "st:f:0" : "st:f:1" }],
        [{ text: `🔔 Admin alerts: ${alertsOn ? "ON" : "OFF"}`, callback_data: alertsOn ? "st:a:0" : "st:a:1" }],
        [{ text: `⏸️ Pause bot: ${paused ? "ON" : "OFF"}`, callback_data: paused ? "st:p:0" : "st:p:1" }],
        [{ text: "🧪 Test scraper", callback_data: "st:test" }],
        [{ text: "❌ Close", callback_data: "st:x" }],
      ],
    },
  };
}

function renderKeys(settings, env = process.env, now = Date.now()) {
  const configured = loadKeys(env);
  const mark = (selected) => (selected ? "✓ " : "");
  const rows = [[{ text: `${mark(settings.keyMode === "auto")}Auto`, callback_data: "st:k:auto" }]];
  for (const id of [1, 2, 3]) {
    const st = slotStatus(id, configured, settings, now);
    const label = st.entry ? `${id} ${maskKey(st.entry.key)} ${st.text}` : `${id} ${st.text}`;
    rows.push([{ text: `${mark(settings.keyMode === String(id))}${label}`, callback_data: `st:k:${id}` }]);
  }
  rows.push([{ text: "⬅️ Back", callback_data: "st:m" }]);
  const warnings = keyWarnings(settings, configured, now).map((w) => w.text);
  return {
    text: [
      "🔑 Scraper key",
      "",
      "Choose which ScraperAPI key the bot uses. ✓ marks the current choice.",
      "Auto uses the lowest-numbered key that is not exhausted.",
      ...(warnings.length ? ["", ...warnings] : []),
    ].join("\n"),
    reply_markup: { inline_keyboard: rows },
  };
}

// ---------------------------------------------------------------------------------------
// Dependencies (injectable for tests; the real ones are only loaded when needed)
// ---------------------------------------------------------------------------------------

function lazyTelegram() {
  const t = () => require("./telegram"); // reads BOT_TOKEN (and .env) only when first used
  return {
    sendMessage: (...a) => t().sendMessage(...a),
    editMessageText: (...a) => t().editMessageText(...a),
    answerCallbackQuery: (...a) => t().answerCallbackQuery(...a),
  };
}

function resolveDeps(d = {}) {
  return {
    env: d.env || process.env,
    now: typeof d.now === "function" ? d.now : Date.now,
    readSettings: d.readSettings || (() => getSettingsStrict()),
    store: d.store || createFirestoreStore(),
    tg: d.tg || lazyTelegram(),
    // The scraper test (Step 8): the runner, the timeout per key and the background hook.
    runTest: d.runTest || ((keys, o) => runKeyTests(keys, o)),
    testTimeoutMs: typeof d.testTimeoutMs === "number" ? d.testTimeoutMs : TEST_TIMEOUT_MS,
    waitUntil: d.waitUntil || ((p) => require("@vercel/functions").waitUntil(p)),
  };
}

// Redacts with the keys of the env this menu runs with (the default would use process.env).
const safeMsg = (e, env) => redactKeys(String((e && e.message) || e), loadKeys(env).map((k) => k.key));

// ---------------------------------------------------------------------------------------
// /settings command
// ---------------------------------------------------------------------------------------

function refusalText(userId, env) {
  const noAdmins = parseAdminIds(env).length === 0;
  const idLine = userId !== undefined && userId !== null ? `Your Telegram user ID: ${userId}` : null;
  const lines = noAdmins
    ? ["⛔ /settings is switched off: no admins are configured (ADMIN_USER_IDS is empty).", idLine, "To become an admin, add your user ID to ADMIN_USER_IDS in Vercel."]
    : ["⛔ /settings is for admins only.", idLine, "If you should have access, ask the bot owner to add your user ID to ADMIN_USER_IDS."];
  return lines.filter(Boolean).join("\n");
}

/**
 * Handles a "/settings" message. Never throws. Reads userModes? No: it never touches it.
 * @param {object} message  Telegram message ({ chat: {id, type}, from: {id} })
 */
async function handleSettingsCommand(message, deps) {
  const d = resolveDeps(deps);
  const chatId = message && message.chat && message.chat.id;
  if (chatId === undefined || chatId === null) return;
  try {
    // 1. Private chats only (nothing about admins is revealed in a group).
    if (message.chat.type !== "private") {
      await d.tg.sendMessage(chatId, MSG_GROUP);
      return;
    }
    // 2. Admins only.
    const userId = message.from && message.from.id;
    if (!isAdmin(userId, d.env)) {
      await d.tg.sendMessage(chatId, refusalText(userId, d.env));
      return;
    }
    // 3. Strict read: no read, no menu.
    let settings;
    try {
      settings = await d.readSettings();
    } catch (e) {
      console.warn(`[settings] Strict read failed: ${safeMsg(e, d.env)}`);
      await d.tg.sendMessage(chatId, MSG_READ_FAILED);
      return;
    }
    const view = renderMain(settings, d.env, d.now());
    await d.tg.sendMessage(chatId, view.text, { reply_markup: view.reply_markup });
  } catch (e) {
    console.error(`[settings] /settings failed: ${safeMsg(e, d.env)}`);
  }
}

// ---------------------------------------------------------------------------------------
// Button presses
// ---------------------------------------------------------------------------------------

/**
 * Handles one "st:" callback query. Answers it EXACTLY once (Telegram allows one answer), so
 * the generic answer in handleCallbackQuery must not run for these. Never throws.
 */
async function handleSettingsCallback(cq, deps) {
  const d = resolveDeps(deps);
  let answered = false;
  const answer = async (text, alert = false) => {
    if (answered) return;
    answered = true;
    try {
      await d.tg.answerCallbackQuery(cq.id, text, alert);
    } catch (e) {
      console.warn(`[settings] answerCallbackQuery failed: ${safeMsg(e, d.env)}`);
    }
  };

  // Edit the menu in place. "message is not modified" (a press that changed nothing) is not an
  // error. Any other failure re-sends the menu as a new message.
  const show = async (chatId, msgId, view, { resend = true } = {}) => {
    let res;
    try {
      res = await d.tg.editMessageText(chatId, msgId, view.text, { reply_markup: view.reply_markup });
    } catch (e) {
      res = { ok: false, description: safeMsg(e, d.env) }; // treated like any other failed edit
    }
    if (res && res.ok) return;
    if (res && /not modified/i.test(res.description || "")) return;
    if (resend) await d.tg.sendMessage(chatId, view.text, { reply_markup: view.reply_markup });
  };

  try {
    // 1. Admin check on the PERSON who pressed, on every press, before anything else.
    const userId = cq.from && cq.from.id;
    if (!isAdmin(userId, d.env)) {
      const none = parseAdminIds(d.env).length === 0;
      await answer(none ? "No admins configured (ADMIN_USER_IDS is empty)." : "Admins only.", true);
      return;
    }

    // 2. Known, current data only.
    const chatId = cq.message && cq.message.chat && cq.message.chat.id;
    const msgId = cq.message && cq.message.message_id;
    const act = parseCallback(cq.data);
    if (!act || chatId === undefined || chatId === null || !msgId) {
      await answer(MSG_OUTDATED, true);
      return;
    }

    if (act.action === "close") {
      await answer();
      await show(chatId, msgId, { text: "Settings closed", reply_markup: { inline_keyboard: [] } }, { resend: false });
      return;
    }

    // The scraper test: no settings read (it never looks at pause or tiers), one transaction for
    // the cooldown, then the work in the background. Report only: see scraperTest.js.
    if (act.action === "test") {
      const keys = loadKeys(d.env);
      if (!keys.length) {
        // Nothing to test: say so and do NOT use up the cooldown.
        await answer(MSG_TEST_NO_KEYS, true);
        return;
      }
      const t = d.now();
      let claim;
      try {
        claim = await d.store.claimTest(t, TEST_INTERVAL_MS);
      } catch (e) {
        // Cannot prove the cooldown: run nothing (fail closed), so a broken database never lets the button spam ScraperAPI.
        console.warn(`[settings] Test cooldown check failed: ${safeMsg(e, d.env)}`);
        await answer(MSG_TEST_START_FAILED, true);
        return;
      }
      if (!claim || claim.claimed !== true) {
        const ago = Math.max(0, t - (claim && typeof claim.lastAt === "number" ? claim.lastAt : t));
        const x = Math.floor(ago / 1000);
        const y = Math.max(1, Math.ceil((TEST_INTERVAL_MS - ago) / 1000));
        await answer(`Test ran ${x} s ago. Try again in ${y} s.`, true);
        return;
      }
      await answer(MSG_TEST_STARTED);
      // Like mc_confirm: Vercel keeps the function alive until this promise settles. It never rejects.
      const job = (async () => {
        let view;
        try {
          view = renderTestResults(await d.runTest(keys, { timeoutMs: d.testTimeoutMs }));
        } catch (e) {
          console.warn(`[settings] Scraper test failed: ${safeMsg(e, d.env)}`);
          view = renderTestFailed();
        }
        try {
          await show(chatId, msgId, view);
        } catch (e) {
          console.warn(`[settings] Could not show the test result: ${safeMsg(e, d.env)}`);
        }
      })();
      try {
        d.waitUntil(job);
      } catch (e) {
        await job; // no background hook available: finish the work inside this call instead
      }
      return;
    }

    // A key that is not configured can never be selected: refuse before reading or writing.
    if (act.action === "key" && act.value !== "auto") {
      if (!loadKeys(d.env).some((k) => String(k.id) === act.value)) {
        await answer(`Key ${act.value} is not configured: set ${KEY_ENV_NAMES[Number(act.value) - 1]} in Vercel`, true);
        return;
      }
    }

    // 3. Strict fresh read. Failure: say so, write nothing, leave the menu as it is.
    let settings;
    try {
      settings = await d.readSettings();
    } catch (e) {
      console.warn(`[settings] Strict read failed: ${safeMsg(e, d.env)}`);
      await answer(MSG_READ_FAILED, true);
      return;
    }

    // 4. Absolute actions. A write happens only when the value actually changes.
    let toast;
    if (["key", "failover", "alerts", "pause"].includes(act.action)) {
      const field = { key: "keyMode", failover: "failover", alerts: "alertsOn", pause: "paused" }[act.action];
      const t = d.now();
      // Pause writes its pair together: ON {paused:true, pausedAt:now}, OFF {paused:false, pausedAt:null}.
      const patch = act.action === "pause"
        ? (act.value ? { paused: true, pausedAt: t } : { paused: false, pausedAt: null })
        : { [field]: act.value };
      // A write happens only when the value changes, so pressing ON while already ON keeps the
      // original pausedAt (and writes nothing).
      if (settings[field] !== patch[field]) {
        try {
          await d.store.saveSettings(patch, userId, t);
        } catch (e) {
          console.warn(`[settings] Save failed: ${safeMsg(e, d.env)}`);
          await answer(MSG_SAVE_FAILED, true);
          return;
        }
        settings = { ...settings, ...patch };
        toast = "Saved";
        if (act.action === "key" || act.action === "failover") {
          // Pinning a key that cannot work while failover is OFF, or turning failover OFF while
          // such a key is pinned: say so right away (keyWarnings is empty when failover is ON).
          const warn = keyWarnings(settings, loadKeys(d.env), d.now());
          if (warn.length) toast = `Saved. ${warn[0].toast}`;
        }
        if (act.action === "pause") toast = act.value ? "Bot paused. Press again to resume" : "Bot resumed.";
      }
    }

    await answer(toast);
    const view = ["main", "failover", "alerts", "pause"].includes(act.action)
      ? renderMain(settings, d.env, d.now())
      : renderKeys(settings, d.env, d.now());
    await show(chatId, msgId, view);
  } catch (e) {
    console.error(`[settings] callback failed: ${safeMsg(e, d.env)}`);
    await answer("Something went wrong, try again", true);
  } finally {
    await answer(); // no-op unless nothing answered yet: the button spinner must always stop
  }
}

module.exports = {
  MSG_OUTDATED,
  MSG_READ_FAILED,
  MSG_SAVE_FAILED,
  MSG_GROUP,
  MSG_TEST_START_FAILED,
  MSG_TEST_STARTED,
  MSG_TEST_NO_KEYS,
  isSettingsCommand,
  parseCallback,
  slotStatus,
  keyWarnings,
  renderMain,
  renderKeys,
  handleSettingsCommand,
  handleSettingsCallback,
};
