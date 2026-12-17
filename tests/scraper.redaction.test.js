"use strict";
// STEP 2: an API key must never reach the logs, even when node-fetch throws an error
// whose message contains the full request URL (it does: "request to <url> failed ...").

const test = require("node:test");
const assert = require("node:assert/strict");
const stub = require("./stubFetch");
const { scrapeProduct } = require("../routing/lib/scraper");

test("no key value appears in any log line when ScraperAPI requests throw", async () => {
  process.env.SCRAPER_API_KEY = stub.FAKE_KEY;
  delete process.env.SCRAPER_API_KEY_2;
  delete process.env.SCRAPER_API_KEY_3;

  stub.reset((url) => {
    if (url.startsWith("https://api.scraperapi.com/")) {
      // Same shape as a real node-fetch network error: the URL (with api_key) is in the message.
      throw new Error(`request to ${url} failed, reason: connect ETIMEDOUT 0.0.0.0:443`);
    }
    if (url.startsWith("https://api.upcitemdb.com/")) return stub.makeResponse(404, "");
    return stub.makeResponse(200, stub.productHtml({ name: "Direct Fetched Product Name" }), { url });
  });

  const { result, logs } = await stub.captureConsole(() => scrapeProduct("https://www.amazon.com/dp/B08N5WRWNW"));

  assert.equal(result.name, "Direct Fetched Product Name", "scrape should still succeed via the direct fetch");
  assert.ok(logs.length > 0, "expected the scraper to log something");
  const leaked = logs.some((line) => stub.ALL_FAKE_KEYS.some((k) => line.includes(k)));
  assert.equal(leaked, false, "an API key value reached the logs");
});
