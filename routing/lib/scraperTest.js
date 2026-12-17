"use strict";
// STEP 8: the "🧪 Test scraper" button. REPORT ONLY.
//
// For every configured ScraperAPI key this makes ONE plain request, in parallel:
//
//     GET https://api.scraperapi.com/?api_key=<key>&url=<TEST_TARGET_URL>
//
// Nothing else: no render, no premium, no country, never the structured Amazon endpoint and
// never /account (the docs do not say what /account returns for a bad key). The docs
// (docs.scraperapi.com, "API Status Codes" and "Credits and requests costs") say:
//   401 = invalid key, 403 = credits exhausted, 429 = too many simultaneous requests,
//   only 200 and 404 are charged, a failed request (500) is not, a normal (flat) request is 1 credit.
//
// What this module NEVER does: write a mark, clear a mark, send an alert, touch usage or read
// the settings document. It has no dependency on the settings store at all. Keys appear in
// results only as "…" + the last 4 characters, and errors are redacted before they are logged.

const { classifyStatus, maskKey, redactKeys } = require("./scraperKeys");

/** The one page every test request asks ScraperAPI to fetch (the docs' own example target). */
const TEST_TARGET_URL = "https://www.example.com";
/** Per key, in milliseconds. */
const TEST_TIMEOUT_MS = 15000;

const MSG_TEST_FAILED = "Test failed, try again";

/** The exact request for one key: only api_key and url. */
function buildTestUrl(apiKey) {
  return `https://api.scraperapi.com/?api_key=${apiKey}&url=${encodeURIComponent(TEST_TARGET_URL)}`;
}

/**
 * Tests one key. NEVER rejects. Resolves { id, tail, kind, status }:
 *   kind "ok" (200 or 404), "exhausted" (403), "invalid" (401), "concurrency" (429),
 *   "http" (any other status, shown with its number), "error" (timeout or network error).
 * `status` is the HTTP status or null. The key itself is never part of the result.
 */
async function testOneKey(entry, { fetchFn, timeoutMs, allKeys }) {
  const tail = maskKey(entry.key);
  let timer;
  try {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (controller) controller.abort();
        reject(new Error(`timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    const res = await Promise.race([
      fetchFn(buildTestUrl(entry.key), controller ? { signal: controller.signal } : {}),
      timedOut,
    ]);
    const status = res ? Number(res.status) : NaN;
    // The body is never used: the status line is the whole answer. Let the connection go.
    try {
      if (res && typeof res.text === "function") Promise.resolve(res.text()).catch(() => {});
    } catch (_) { /* ignore */ }
    if (status === 200 || status === 404) return { id: entry.id, tail, kind: "ok", status };
    const c = classifyStatus(status);
    if (c === "exhausted" || c === "invalid" || c === "concurrency") return { id: entry.id, tail, kind: c, status };
    const real = Number.isInteger(status) && status >= 100 && status <= 599;
    return { id: entry.id, tail, kind: real ? "http" : "error", status: real ? status : null };
  } catch (e) {
    // node-fetch error text contains the request URL (and so the key): redact before logging.
    console.warn(`[test] Key ${entry.id} ${tail}: request failed: ${redactKeys(String((e && e.message) || e), allKeys)}`);
    return { id: entry.id, tail, kind: "error", status: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Tests every key in parallel. NEVER rejects.
 * @param {{id:number,key:string}[]} keys  from loadKeys()
 * @param {object} [o]  { fetchFn, timeoutMs } (injectable for tests)
 */
async function runKeyTests(keys, o = {}) {
  const fetchFn = o.fetchFn || require("node-fetch");
  const timeoutMs = typeof o.timeoutMs === "number" ? o.timeoutMs : TEST_TIMEOUT_MS;
  const allKeys = keys.map((k) => k.key);
  return Promise.all(keys.map((k) => testOneKey(k, { fetchFn, timeoutMs, allKeys })));
}

function resultLine(r) {
  const head = `Key ${r.id} ${r.tail}:`;
  switch (r.kind) {
    case "ok": return `${head} OK`;
    case "exhausted": return `${head} exhausted (403)`;
    case "invalid": return `${head} invalid (401)`;
    case "concurrency": return `${head} rate limited (429)`;
    case "http": return `${head} error (HTTP ${r.status})`;
    default: return `${head} error or timeout`;
  }
}

/** Plain text + a Back button. Pure. */
function renderTestResults(results) {
  const lines = [
    "🧪 Scraper test",
    "",
    ...results.map(resultLine),
    "",
    "Report only: no key was marked or cleared, nothing was saved and no alert was sent.",
    "The test may use up to about 1 credit per key that answered (not confirmed by the docs). Failed requests are not charged, according to the docs' status-code page.",
  ];
  return {
    text: lines.join("\n"),
    reply_markup: { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "st:m" }]] },
  };
}

/** What the menu message becomes when the background work itself failed. */
function renderTestFailed() {
  return {
    text: MSG_TEST_FAILED,
    reply_markup: { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "st:m" }]] },
  };
}

module.exports = {
  TEST_TARGET_URL,
  TEST_TIMEOUT_MS,
  MSG_TEST_FAILED,
  buildTestUrl,
  testOneKey,
  runKeyTests,
  renderTestResults,
  renderTestFailed,
};
