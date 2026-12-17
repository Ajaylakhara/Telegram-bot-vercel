"use strict";
// STEP 1: the key now flows in through a key session / parameter instead of a direct
// env read, and the structured call reports its HTTP status (nothing acts on it yet).

const test = require("node:test");
const assert = require("node:assert/strict");
const stub = require("./stubFetch");
const { scrapeProduct, scrapeAmazonStructured } = require("../routing/lib/scraper");

const K1 = stub.FAKE_KEY;
const K2 = stub.FAKE_KEY_2;
const AMAZON = "https://www.amazon.com/dp/B08N5WRWNW";

const structuredOk = () =>
  stub.makeResponse(200, "", { json: { name: "Test Product Alpha Name", main_image: "https://m.media-amazon.com/images/I/71abcdEFGH.jpg", upc: "012345678905", pricing: "$10.00", brand: "Acme" } });

test("scrapeAmazonStructured returns the product and status 200 on success", async () => {
  stub.reset(() => structuredOk());
  const { result } = await stub.captureConsole(() => scrapeAmazonStructured("B08N5WRWNW", 5000, K1));
  assert.equal(result.product.name, "Test Product Alpha Name");
  assert.equal(result.status, 200);
  assert.equal(result.error, null);
});

test("scrapeAmazonStructured surfaces the HTTP status on failure (403, 401, 429, 500)", async () => {
  for (const status of [403, 401, 429, 500]) {
    stub.reset(() => stub.makeResponse(status, ""));
    const { result } = await stub.captureConsole(() => scrapeAmazonStructured("B08N5WRWNW", 5000, K1));
    assert.equal(result.product, null, `status ${status}`);
    assert.equal(result.status, status);
  }
});

test("scrapeAmazonStructured with no key or no ASIN makes no request", async () => {
  stub.reset(() => structuredOk());
  const a = await scrapeAmazonStructured("B08N5WRWNW", 5000, "");
  const b = await scrapeAmazonStructured("", 5000, K1);
  assert.deepEqual(a, { product: null, status: null, error: null });
  assert.deepEqual(b, { product: null, status: null, error: null });
  assert.equal(stub.calls.length, 0);
});

test("scrapeAmazonStructured: a thrown network error gives status null and a redacted message", async () => {
  stub.reset((url) => { throw new Error(`request to ${url} failed, reason: connect ETIMEDOUT`); });
  const { result } = await stub.captureConsole(() => scrapeAmazonStructured("B08N5WRWNW", 5000, K1));
  assert.equal(result.product, null);
  assert.equal(result.status, null);
  assert.ok(result.error.includes("ETIMEDOUT"));
  assert.ok(!result.error.includes(K1), "key must not be in the returned error");
});

test("scrapeAmazonStructured: HTTP 200 without a name gives no product, status 200", async () => {
  stub.reset(() => stub.makeResponse(200, "", { json: {} }));
  const { result } = await stub.captureConsole(() => scrapeAmazonStructured("B08N5WRWNW", 5000, K1));
  assert.deepEqual(result, { product: null, status: 200, error: null });
});

test("scrapeProduct uses the key from an explicit session, not the environment", async () => {
  process.env.SCRAPER_API_KEY = K1; // env says key 1 ...
  stub.reset((url) => (url.includes("/structured/amazon/product") ? structuredOk() : stub.makeResponse(404, "")));
  const session = { current: () => ({ id: 2, key: K2 }) }; // ... session says key 2
  await stub.captureConsole(() => scrapeProduct(AMAZON, 0, null, session));
  assert.equal(stub.calls.length, 1);
  assert.ok(stub.calls[0].includes(`api_key=${K2}&`), "request must carry the session's key");
  assert.ok(!stub.calls[0].includes(K1), "request must not carry the env key");
});

test("scrapeProduct with a session that has no key makes no ScraperAPI call", async () => {
  process.env.SCRAPER_API_KEY = K1;
  stub.reset((url) => {
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    return stub.makeResponse(200, stub.productHtml({ name: "No Session Key Product" }), { url });
  });
  await stub.captureConsole(() => scrapeProduct(AMAZON, 0, null, { current: () => null }));
  assert.ok(!stub.calls.some((u) => u.includes("api.scraperapi.com")));
});

test("the session is read for every attempt of one product (retries share the session)", async () => {
  let reads = 0;
  const session = { current: () => { reads += 1; return { id: 1, key: K1 }; } };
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
  const { result } = await stub.captureConsole(() => scrapeProduct(AMAZON, 0, null, session));
  assert.equal(result.name, "Second Attempt Product Name");
  assert.equal(reads, 2, "one read per attempt");
  assert.ok(stub.calls.filter((u) => u.includes("api.scraperapi.com")).every((u) => u.includes(`api_key=${K1}`)));
});
