"use strict";
// STEP 1 PROOF: with only SCRAPER_API_KEY set, every outbound URL must be
// byte-identical to what the pre-refactor scraper sent. The expected URLs below are
// written out literally (not built by shared code) and were first verified against
// the ORIGINAL scraper.js, then against the refactored one.

const test = require("node:test");
const assert = require("node:assert/strict");
const stub = require("./stubFetch");
const { scrapeProduct } = require("../routing/lib/scraper");

const K = stub.FAKE_KEY;
const AMAZON = "https://www.amazon.com/dp/B08N5WRWNW";
const STRUCTURED = `https://api.scraperapi.com/structured/amazon/product?api_key=${K}&asin=B08N5WRWNW&country_code=us`;
const UPC_LOOKUP = "https://api.upcitemdb.com/prod/trial/lookup?asin=B08N5WRWNW";
const AMAZON_PAGE_VIA_SCRAPER = `https://api.scraperapi.com/?api_key=${K}&url=https%3A%2F%2Fwww.amazon.com%2Fdp%2FB08N5WRWNW`;
const WALMART_PAGE_VIA_SCRAPER = `https://api.scraperapi.com/?api_key=${K}&url=https%3A%2F%2Fwww.walmart.com%2Fip%2F123456789`;

function assertUrls(actual, expected) {
  const same = actual.length === expected.length && actual.every((u, i) => u === expected[i]);
  assert.ok(
    same,
    `Outbound URLs differ.\n actual:   ${JSON.stringify(actual.map(stub.scrub))}\n expected: ${JSON.stringify(expected.map(stub.scrub))}`
  );
}

const structuredOk = () =>
  stub.makeResponse(200, "", {
    json: { name: "Test Product Alpha Name", main_image: "https://m.media-amazon.com/images/I/71abcdEFGH.jpg", upc: "012345678905", pricing: "$10.00", brand: "Acme" },
  });

function setEnv(key) {
  delete process.env.SCRAPER_API_KEY_2;
  delete process.env.SCRAPER_API_KEY_3;
  if (key === undefined) delete process.env.SCRAPER_API_KEY;
  else process.env.SCRAPER_API_KEY = key;
}

async function run(url) {
  const { result } = await stub.captureConsole(() => scrapeProduct(url));
  return result;
}

test("Amazon, structured API succeeds: exactly one ScraperAPI URL", async () => {
  setEnv(K);
  stub.reset((url) => (url.includes("/structured/amazon/product") ? structuredOk() : stub.makeResponse(404, "")));
  const r = await run(AMAZON);
  assert.equal(r.name, "Test Product Alpha Name");
  assertUrls(stub.calls, [STRUCTURED]);
});

test("Key with surrounding whitespace is trimmed in the URL", async () => {
  setEnv(`  ${K}  `);
  stub.reset((url) => (url.includes("/structured/amazon/product") ? structuredOk() : stub.makeResponse(404, "")));
  await run(AMAZON);
  assertUrls(stub.calls, [STRUCTURED]);
});

test("Amazon, structured 403 and page-fetch 403: URL order, then direct fetch", async () => {
  setEnv(K);
  stub.reset((url) => {
    if (url.startsWith("https://api.scraperapi.com/")) return stub.makeResponse(403, "");
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    return stub.makeResponse(200, stub.productHtml({ name: "Direct Fetched Product Name" }), { url });
  });
  const r = await run(AMAZON);
  assert.equal(r.name, "Direct Fetched Product Name");
  assertUrls(stub.calls, [STRUCTURED, UPC_LOOKUP, AMAZON_PAGE_VIA_SCRAPER, AMAZON]);
});

test("Amazon, structured 500 then page fetch via ScraperAPI succeeds", async () => {
  setEnv(K);
  stub.reset((url) => {
    if (url.includes("/structured/amazon/product")) return stub.makeResponse(500, "");
    if (url.startsWith("https://api.scraperapi.com/")) return stub.makeResponse(200, stub.productHtml({ name: "Page Fetched Product Name" }), { url });
    return stub.makeResponse(404, "");
  });
  const r = await run(AMAZON);
  assert.equal(r.name, "Page Fetched Product Name");
  assertUrls(stub.calls, [STRUCTURED, UPC_LOOKUP, AMAZON_PAGE_VIA_SCRAPER]);
});

test("Retry after a blocked page reuses the same page URL and never repeats the structured call", async () => {
  setEnv(K);
  let pageHits = 0;
  stub.reset((url) => {
    if (url.includes("/structured/amazon/product")) return stub.makeResponse(500, "");
    if (url.startsWith("https://api.scraperapi.com/")) {
      pageHits += 1;
      return pageHits === 1
        ? stub.makeResponse(503, "<html><title>x</title></html>", { url })
        : stub.makeResponse(200, stub.productHtml({ name: "Second Attempt Product Name" }), { url });
    }
    return stub.makeResponse(404, "");
  });
  const r = await run(AMAZON);
  assert.equal(r.name, "Second Attempt Product Name");
  assertUrls(stub.calls, [STRUCTURED, UPC_LOOKUP, AMAZON_PAGE_VIA_SCRAPER, UPC_LOOKUP, AMAZON_PAGE_VIA_SCRAPER]);
});

test("Walmart: bare walmart.com is normalised to www and fetched once via ScraperAPI", async () => {
  setEnv(K);
  stub.reset((url) =>
    url.startsWith("https://api.scraperapi.com/")
      ? stub.makeResponse(200, stub.productHtml({ name: "Walmart Test Product Name", gtin: "012345678905" }), { url })
      : stub.makeResponse(404, "")
  );
  const r = await run("https://walmart.com/ip/123456789");
  assert.equal(r.name, "Walmart Test Product Name");
  assertUrls(stub.calls, [WALMART_PAGE_VIA_SCRAPER]);
});

test("No key set: no ScraperAPI URL at all, same fallback order as before", async () => {
  setEnv(undefined);
  stub.reset((url) => {
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    return stub.makeResponse(200, stub.productHtml({ name: "No Key Product Name" }), { url });
  });
  const r = await run(AMAZON);
  assert.equal(r.name, "No Key Product Name");
  assertUrls(stub.calls, [UPC_LOOKUP, AMAZON]);
  assert.ok(!stub.calls.some((u) => u.includes("api.scraperapi.com")));
});

// ---------------------------------------------------------------------------
// STEP 3. The tests above call scrapeProduct(url) with no session, i.e. the legacy
// single-key fallback, and are UNCHANGED. Below, the same scenarios go through a real
// createKeySession() with the settings document absent, which is what every flow in
// the bot now does. The URLs must be identical.
// ---------------------------------------------------------------------------

const { createKeySession } = require("../routing/lib/scraperKeys");
const { getSettings } = require("../routing/lib/settingsStore");
const { makeFakeDb } = require("./fakeDb");

/** A session as the flows build it, with botSettings/global absent. */
async function absentDocSession() {
  const { db } = makeFakeDb(); // doc does not exist
  const { result } = await stub.captureConsole(() => createKeySession({ readSettings: () => getSettings({ db }) }));
  return result;
}

async function runWithSession(url, session) {
  const { result } = await stub.captureConsole(() => scrapeProduct(url, 0, null, session));
  return result;
}

test("[session, doc absent, only SCRAPER_API_KEY] structured success: same URL as Step 1", async () => {
  setEnv(K);
  stub.reset((url) => (url.includes("/structured/amazon/product") ? structuredOk() : stub.makeResponse(404, "")));
  const r = await runWithSession(AMAZON, await absentDocSession());
  assert.equal(r.name, "Test Product Alpha Name");
  assertUrls(stub.calls, [STRUCTURED]);
});

test("[session, doc absent, only SCRAPER_API_KEY] 403 chain: same URLs, same order as Step 1", async () => {
  setEnv(K);
  stub.reset((url) => {
    if (url.startsWith("https://api.scraperapi.com/")) return stub.makeResponse(403, "");
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    return stub.makeResponse(200, stub.productHtml({ name: "Direct Fetched Product Name" }), { url });
  });
  await runWithSession(AMAZON, await absentDocSession());
  assertUrls(stub.calls, [STRUCTURED, UPC_LOOKUP, AMAZON_PAGE_VIA_SCRAPER, AMAZON]);
});

test("[session, doc absent, only SCRAPER_API_KEY] Walmart: same URL as Step 1", async () => {
  setEnv(K);
  stub.reset((url) =>
    url.startsWith("https://api.scraperapi.com/")
      ? stub.makeResponse(200, stub.productHtml({ name: "Walmart Test Product Name", gtin: "012345678905" }), { url })
      : stub.makeResponse(404, "")
  );
  await runWithSession("https://walmart.com/ip/123456789", await absentDocSession());
  assertUrls(stub.calls, [WALMART_PAGE_VIA_SCRAPER]);
});

test("[session, doc absent, no keys] no ScraperAPI URL at all", async () => {
  setEnv(undefined);
  stub.reset((url) => {
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    return stub.makeResponse(200, stub.productHtml({ name: "No Key Product Name" }), { url });
  });
  await runWithSession(AMAZON, await absentDocSession());
  assertUrls(stub.calls, [UPC_LOOKUP, AMAZON]);
});

// CHANGED IN STEP 3 (deliberately). Steps 1-2 asserted that with only SCRAPER_API_KEY_2
// set, ScraperAPI was never called (slot 2 did not exist yet). Now slots 2 and 3 are real:
// the Auto rule uses the lowest-id configured key, so key 2 is used when it is the only one.
test("Only SCRAPER_API_KEY_2 set (no SCRAPER_API_KEY): key 2 is used", async () => {
  setEnv(undefined);
  process.env.SCRAPER_API_KEY_2 = stub.FAKE_KEY_2;
  stub.reset((url) => (url.includes("/structured/amazon/product") ? structuredOk() : stub.makeResponse(404, "")));
  const session = await absentDocSession();
  await runWithSession(AMAZON, session);
  delete process.env.SCRAPER_API_KEY_2;
  assertUrls(stub.calls, [
    `https://api.scraperapi.com/structured/amazon/product?api_key=${stub.FAKE_KEY_2}&asin=B08N5WRWNW&country_code=us`,
  ]);
});

test("With NO session (legacy fallback) slot 2 is still ignored, exactly as in Steps 1-2", async () => {
  setEnv(undefined);
  process.env.SCRAPER_API_KEY_2 = stub.FAKE_KEY_2;
  stub.reset((url) => {
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    return stub.makeResponse(200, stub.productHtml({ name: "Key Two Only Product" }), { url });
  });
  await run(AMAZON);
  delete process.env.SCRAPER_API_KEY_2;
  assert.ok(!stub.calls.some((u) => u.includes("api.scraperapi.com")));
});
