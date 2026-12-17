"use strict";
// Test helper (not a test file). Replaces the `node-fetch` module in require.cache
// with a recorder, so tests can see every outbound URL without touching the network.
//
// IMPORTANT: require this helper BEFORE requiring routing/lib/scraper.js.
// Every key used here is a fake test string. Tests never read .env or real env keys.

const Module = require("module");

const FAKE_KEY = "fakekey_0123456789abcdef_AAAA1111";
const FAKE_KEY_2 = "fakekey_9876543210fedcba_BBBB2222";
const FAKE_KEY_3 = "fakekey_5555555555aaaaaaaa_CCCC3333";
const ALL_FAKE_KEYS = [FAKE_KEY, FAKE_KEY_2, FAKE_KEY_3];

const calls = [];
let responder = () => makeResponse(404, "");

function makeResponse(status, body, extra = {}) {
  const headers = extra.headers || {};
  return {
    ok: status >= 200 && status < 300,
    status,
    url: extra.url || "",
    headers: { get: (h) => headers[String(h).toLowerCase()] || null },
    json: async () => (extra.json !== undefined ? extra.json : JSON.parse(body)),
    text: async () => body,
  };
}

function stubFetch(url, opts) {
  calls.push(String(url));
  return Promise.resolve().then(() => responder(String(url), opts));
}

const nodeFetchPath = require.resolve("node-fetch");
const fakeModule = new Module(nodeFetchPath);
fakeModule.filename = nodeFetchPath;
fakeModule.loaded = true;
fakeModule.exports = stubFetch;
require.cache[nodeFetchPath] = fakeModule;

/** Clears recorded URLs and installs a new responder: (url, opts) => response | throws. */
function reset(newResponder) {
  calls.length = 0;
  responder = newResponder || (() => makeResponse(404, ""));
}

/** A product page big enough to pass the scraper's "blocked page" size check. */
function productHtml({ name, image = "https://m.media-amazon.com/images/I/71abcdEFGH.jpg", gtin = "012345678905", price = "19.99" }) {
  const ld = JSON.stringify({
    "@type": "Product",
    name,
    image,
    gtin13: gtin,
    brand: { name: "Acme" },
    offers: { price },
  });
  return (
    `<html><head><title>${name}</title><script type="application/ld+json">${ld}</script></head>` +
    `<body><!--${"x".repeat(6000)}--></body></html>`
  );
}

/** Runs fn with console muted; returns { result, logs } where logs is every string logged. */
async function captureConsole(fn) {
  const logs = [];
  const saved = {};
  const names = ["log", "warn", "error", "info", "debug"];
  for (const n of names) {
    saved[n] = console[n];
    console[n] = (...args) => logs.push(args.map((a) => (typeof a === "string" ? a : String(a && a.message ? a.message : a))).join(" "));
  }
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    for (const n of names) console[n] = saved[n];
  }
}

/** Replaces fake key values so assertion messages can never show a key. */
function scrub(s) {
  let out = String(s);
  for (const k of ALL_FAKE_KEYS) out = out.split(k).join("<KEY>");
  return out;
}

module.exports = { FAKE_KEY, FAKE_KEY_2, FAKE_KEY_3, ALL_FAKE_KEYS, calls, makeResponse, reset, productHtml, captureConsole, scrub };
