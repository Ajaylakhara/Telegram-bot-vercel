"use strict";
// ScraperAPI key helpers.
//
// Keys come from env vars and are never stored or printed in full. Which key a flow
// uses is decided ONCE per flow by createKeySession() from botSettings/global.
//
// A session is shared by every product of one flow. It also owns what happens when
// ScraperAPI rejects a key: it marks the key (403 exhausted / 401 invalid), moves the
// flow to another usable key when failover allows, and tells the admins. All of that
// bookkeeping runs in the background and is awaited in session.flush(); it can never
// slow down or break a scrape. tiers/paused are read into the session but NOT enforced.

const {
  getSettings,
  normalizeSettings,
  defaultSettings,
  createFirestoreStore,
  ALERT_INTERVAL_MS,
} = require("./settingsStore");
const { parseAdminIds, sendToAdmins } = require("./alerts");

// Slot 1 is the original variable, so a bot with only SCRAPER_API_KEY keeps working.
const KEY_ENV_NAMES = ["SCRAPER_API_KEY", "SCRAPER_API_KEY_2", "SCRAPER_API_KEY_3"];

// A key marked exhausted is skipped by Auto for this long, then tried again.
// (ScraperAPI's quota resets monthly and a failed 403 call is not charged, so a
// re-probe is cheap.)
const EXHAUSTED_TTL_MS = 6 * 60 * 60 * 1000;

// Values shorter than this are never used for literal redaction (avoids mangling
// ordinary text if someone sets a tiny placeholder value).
const MIN_REDACT_LENGTH = 8;

/** Configured keys as [{ id, key }] (id 1..3, trimmed, empty ones skipped). */
function loadKeys(env = process.env) {
  const keys = [];
  KEY_ENV_NAMES.forEach((name, i) => {
    const key = String(env[name] || "").trim();
    if (key) keys.push({ id: i + 1, key });
  });
  return keys;
}

/** Safe display form of a key: "…" plus its last 4 characters; never more. */
function maskKey(key) {
  const k = String(key || "").trim();
  if (!k) return "";
  if (k.length < 8) return "…"; // too short to reveal any of it
  return "…" + k.slice(-4);
}

/**
 * What an HTTP status from ScraperAPI means for the KEY (not for the page):
 *   403 -> "exhausted"   monthly credits used up (docs.scraperapi.com, API status codes)
 *   401 -> "invalid"     bad API key
 *   429 -> "concurrency" too many simultaneous requests: NOT a quota problem
 *   anything else (200, 404, 500, null, ...) -> "other"
 */
function classifyStatus(status) {
  const s = Number(status);
  if (s === 403) return "exhausted";
  if (s === 401) return "invalid";
  if (s === 429) return "concurrency";
  return "other";
}

/**
 * Removes API keys from text meant for logs. Masks `api_key=...` query values and,
 * separately, any literal configured key value (it can appear without the prefix).
 * `keys` is an array of key strings; by default every key set in the environment.
 */
function redactKeys(msg, keys) {
  let out = String(msg == null ? "" : msg).replace(/api_key=[^&\s"')]+/gi, "api_key=***");
  const list = keys || loadKeys().map((k) => k.key);
  for (const key of list) {
    const k = String(key || "").trim();
    if (k.length >= MIN_REDACT_LENGTH) out = out.split(k).join("***");
  }
  return out;
}

/** True when key `id` carries an exhausted mark younger than the TTL. */
function isExhausted(settings, id, now = Date.now()) {
  const mark = settings && settings.keys && settings.keys[String(id)];
  const at = mark && mark.exhaustedAt;
  if (typeof at !== "number") return false;
  return now - at < EXHAUSTED_TTL_MS;
}

/**
 * Picks the key a flow starts with. Pure: no I/O.
 *
 * "Usable" = configured and not carrying an exhausted mark younger than the TTL.
 * Auto always fails over, so the failover setting only matters when a key is pinned.
 *
 *   Auto                                  lowest usable key; none -> null
 *   Pinned, failover ON,  pinned usable   the pinned key
 *   Pinned, failover ON,  pinned exhausted / not configured
 *                                         the lowest OTHER usable key; none -> null
 *   Pinned, failover OFF, pinned configured      the pinned key, even if marked exhausted
 *   Pinned, failover OFF, pinned not configured  null (no ScraperAPI call; fallback tiers)
 *
 * null makes the scraper skip ScraperAPI and use the fallback tiers.
 * Returns { entry: {id, key} | null, reason }.
 */
function resolveKey(configured, settings, now = Date.now()) {
  if (!configured.length) return { entry: null, reason: "no-keys-configured" };

  const usable = (k) => !isExhausted(settings, k.id, now);
  const lowestUsable = (exceptId) => configured.find((k) => k.id !== exceptId && usable(k)) || null;

  if (settings.keyMode === "auto") {
    const k = lowestUsable();
    return k ? { entry: k, reason: "auto" } : { entry: null, reason: "all-exhausted" };
  }

  const pinned = configured.find((k) => String(k.id) === settings.keyMode) || null;

  if (!settings.failover) {
    return pinned
      ? { entry: pinned, reason: "pinned" }
      : { entry: null, reason: "pinned-not-configured-failover-off" };
  }

  if (pinned && usable(pinned)) return { entry: pinned, reason: "pinned" };
  const other = lowestUsable(pinned ? pinned.id : undefined);
  if (other) return { entry: other, reason: pinned ? "pinned-exhausted" : "pinned-not-configured" };
  return { entry: null, reason: pinned ? "pinned-exhausted-all-exhausted" : "pinned-not-configured-all-exhausted" };
}

// ---------- Alert wording (only ever the masked key: "…" + last 4 characters) ----------

function keyAlertText({ id, key, kind, movedTo }) {
  const head = `⚠️ Key ${id} ${maskKey(key)}`;
  const moved = movedTo ? ` Switched to Key ${movedTo.id} ${maskKey(movedTo.key)}.` : " Auto-failover is OFF, so no other key was tried.";
  if (kind === "invalid") return `${head} invalid: check the env var ${KEY_ENV_NAMES[id - 1]}.${moved}`;
  return movedTo
    ? `${head} exhausted, switched to Key ${movedTo.id} ${maskKey(movedTo.key)}.`
    : `${head} exhausted.${moved}`;
}

function criticalAlertText(failed) {
  const last = failed ? ` Last failure: Key ${failed.id} ${maskKey(failed.key)} (HTTP ${failed.code}).` : "";
  return `🚨 All ScraperAPI keys are exhausted or invalid, using fallback tiers (UPCItemDB, direct fetch).${last}`;
}

const freezeEntry = (e) => (e ? Object.freeze({ id: e.id, key: e.key }) : null);

/**
 * Key session for ONE scrape flow. Reads settings exactly once and resolves the starting
 * key. Never throws: any problem falls back to the default settings.
 *
 *   session.current()                 -> { id, key } | null   the key to use NOW (it changes
 *                                         only when a key fails and failover moves the flow)
 *   session.reportFailure(id, status, ctx) -> { id, key } | null
 *        ScraperAPI answered `status` for key `id`. 403 marks it exhausted, 401 invalid; any
 *        other status (429, 5xx, null for timeouts and network errors) changes NOTHING.
 *        Idempotent per key. Returns the key this PRODUCT should repeat its call on (at most
 *        once per product, tracked in ctx.switches), or null.
 *   session.reportSuccess(id)         a call on key `id` worked; a marked key is cleared (once per flow)
 *   session.flush()                   awaits every background write and alert; never throws
 *   session.tiers / paused / keyMode / failover / alertsOn   snapshots (tiers/paused not enforced)
 *
 * @param {object}   [opts]
 * @param {object}   [opts.env]           defaults to process.env
 * @param {function} [opts.now]           () => ms, for tests
 * @param {function} [opts.readSettings]  async () => settings. Injecting it (tests) also turns
 *                                        Firestore writes and Telegram alerts OFF unless
 *                                        `store` / `notify` are injected too.
 * @param {object}   [opts.store]         { markFailure, clearMark, claimAlert }; null disables writes
 * @param {function} [opts.notify]        (adminId, text) => Promise; defaults to the Telegram send
 * @param {string[]} [opts.adminIds]      defaults to ADMIN_USER_IDS
 */
async function createKeySession(opts = {}) {
  const env = opts.env || process.env;
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const injected = typeof opts.readSettings === "function";
  const readSettings = injected ? opts.readSettings : () => getSettings();
  const store = opts.store !== undefined ? opts.store : injected ? null : createFirestoreStore();
  const canNotify = opts.notify !== undefined || !injected;
  const adminIds = opts.adminIds || parseAdminIds(env);

  let settings;
  try {
    settings = normalizeSettings(await readSettings());
  } catch (e) {
    console.warn(`[keys] Settings unavailable, using defaults: ${e && e.message}`);
    settings = defaultSettings();
  }

  const configured = loadKeys(env);
  const keyValues = configured.map((k) => k.key);
  const redact = (s) => redactKeys(s, keyValues);
  const initial = resolveKey(configured, settings, now());
  const effectiveFailover = settings.keyMode === "auto" || settings.failover;

  const st = { current: freezeEntry(initial.entry), bad: new Set(), cleared: new Set() };
  const pending = [];

  const isUsable = (id) => configured.some((k) => k.id === id) && !st.bad.has(id) && !isExhausted(settings, id, now());
  const lowestUsableOther = (exceptId) => configured.find((k) => k.id !== exceptId && isUsable(k.id)) || null;

  // Runs fn in the background; a failure is logged (redacted) and swallowed.
  function track(fn) {
    const p = Promise.resolve()
      .then(fn)
      .catch((e) => console.warn(`[keys] Background task failed: ${redact(e && e.message)}`));
    pending.push(p);
    return p;
  }

  async function flush({ timeoutMs = 5000 } = {}) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
    const drain = (async () => {
      while (pending.length) await Promise.allSettled(pending.splice(0));
      return "done";
    })();
    try {
      if ((await Promise.race([drain, timeout])) === "timeout") {
        console.warn(`[keys] flush gave up after ${timeoutMs} ms; ${pending.length} task(s) still running`);
      }
    } catch (_) {
      // never throws
    } finally {
      clearTimeout(timer);
    }
  }

  // At most one alert of each kind per hour, across all instances: the snapshot is checked
  // first (free), then a Firestore transaction decides the race between instances.
  function alertTask(field, respectAlertsOff, buildText) {
    track(async () => {
      if (respectAlertsOff && !settings.alertsOn) return; // per-key alerts can be muted
      const last = settings[field];
      if (typeof last === "number" && now() - last < ALERT_INTERVAL_MS) return;
      if (!store || !canNotify) return;
      if (!adminIds.length) {
        console.log("[alerts] ADMIN_USER_IDS is empty, no alert sent");
        return;
      }
      if (!(await store.claimAlert(field, now()))) return;
      await sendToAdmins(redact(buildText()), { adminIds, send: opts.notify });
    });
  }

  function reportFailure(id, status, ctx) {
    const kind = classifyStatus(status);
    if (kind !== "exhausted" && kind !== "invalid") return null; // 429, 5xx, timeouts: no mark, no switch
    const failed = configured.find((k) => k.id === id);
    if (!failed) return null;

    if (!st.bad.has(id)) {
      // First report of this key in this flow: mark it, move the flow, alert. Everyone
      // else who fails on this key later (parallel products) skips all of this.
      st.bad.add(id);
      const code = String(Number(status));
      // A fresh mark already exists (key used despite it): do not extend its TTL.
      if (store && !isExhausted(settings, id, now())) track(() => store.markFailure(id, code, now()));

      if (effectiveFailover && (!st.current || st.current.id === id)) st.current = freezeEntry(lowestUsableOther(id));
      const movedTo = effectiveFailover && st.current && st.current.id !== id ? st.current : null;
      console.log(
        `[keys] Key ${id} ${maskKey(failed.key)} rejected with HTTP ${code} (${kind}); ` +
          (movedTo ? `flow moved to Key ${movedTo.id} ${maskKey(movedTo.key)}` : "no switch")
      );

      if (!configured.some((k) => isUsable(k.id))) {
        alertTask("lastCriticalAlertAt", false, () => criticalAlertText({ id, key: failed.key, code }));
      } else {
        alertTask("lastAlertAt", true, () => keyAlertText({ id, key: failed.key, kind, movedTo }));
      }
    }

    // What THIS product may do: one switch per product, to the flow's current usable key.
    if (!effectiveFailover || !ctx || (ctx.switches || 0) >= 1) return null;
    const cur = st.current;
    if (cur && cur.id !== id && isUsable(cur.id)) {
      ctx.switches = (ctx.switches || 0) + 1;
      return cur;
    }
    return null;
  }

  function reportSuccess(id) {
    const mark = settings.keys[String(id)];
    if (!mark || mark.exhaustedAt === null) return; // not marked: nothing to clear
    if (st.cleared.has(id) || st.bad.has(id)) return; // once per flow, never for a key that failed in this flow
    st.cleared.add(id);
    if (store) track(() => store.clearMark(id, now()));
  }

  console.log(
    st.current
      ? `[keys] ScraperAPI key #${st.current.id} (${maskKey(st.current.key)}) | mode=${settings.keyMode} (${initial.reason})`
      : `[keys] No ScraperAPI key in use | mode=${settings.keyMode} (${initial.reason}), configured=${configured.length}`
  );
  // A paused flow scrapes nothing, so it must not raise the flow-start "all keys exhausted" alert.
  if (!st.current && /all-exhausted$/.test(initial.reason) && !settings.paused) {
    alertTask("lastCriticalAlertAt", false, () => criticalAlertText(null));
  }

  return {
    current: () => st.current,
    reportFailure,
    reportSuccess,
    flush,
    keyMode: settings.keyMode,
    failover: settings.failover,
    alertsOn: settings.alertsOn,
    paused: settings.paused,
    tiers: Object.freeze({ ...settings.tiers }),
    reason: initial.reason,
  };
}

/**
 * Fallback used by scrapeProduct when a caller passes no session (no Firestore, no
 * settings): just SCRAPER_API_KEY, exactly as before Step 1. Every flow in the bot now
 * passes a real session; this only protects direct callers and tests. It never marks,
 * switches or alerts.
 */
function createLegacyKeySession(env = process.env) {
  const key = String(env.SCRAPER_API_KEY || "").trim();
  const entry = key ? { id: 1, key } : null;
  return {
    current: () => entry,
    reportFailure: () => null,
    reportSuccess: () => {},
    flush: async () => {},
    keyMode: "auto",
    failover: true,
    alertsOn: true,
    paused: false,
    tiers: Object.freeze({ ...defaultSettings().tiers }),
    reason: "legacy",
  };
}

/** For a flow's `finally`: awaits the session's background work. Never throws. */
async function flushKeySession(sessionPromise) {
  try {
    const session = await sessionPromise;
    if (session && typeof session.flush === "function") await session.flush();
  } catch (_) {
    // flushing must never break a flow
  }
}

module.exports = {
  KEY_ENV_NAMES,
  EXHAUSTED_TTL_MS,
  loadKeys,
  maskKey,
  classifyStatus,
  redactKeys,
  isExhausted,
  resolveKey,
  createKeySession,
  createLegacyKeySession,
  flushKeySession,
};
