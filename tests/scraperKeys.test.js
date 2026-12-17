"use strict";
// STEP 2: pure helpers in routing/lib/scraperKeys.js. No network, no Firestore.

const test = require("node:test");
const assert = require("node:assert/strict");
const { KEY_ENV_NAMES, loadKeys, maskKey, classifyStatus, redactKeys, createLegacyKeySession } = require("../routing/lib/scraperKeys");

const KEY_A = "fakekey_0123456789abcdef_AAAA1111";
const KEY_B = "fakekey_9876543210fedcba_BBBB2222";

test("classifyStatus: 403 exhausted, 401 invalid, 429 concurrency, rest other", () => {
  assert.equal(classifyStatus(403), "exhausted");
  assert.equal(classifyStatus("403"), "exhausted");
  assert.equal(classifyStatus(401), "invalid");
  assert.equal(classifyStatus(429), "concurrency");
  for (const s of [200, 404, 500, 503, 400, 0, null, undefined, "abc"]) {
    assert.equal(classifyStatus(s), "other", `status ${String(s)}`);
  }
});

test("maskKey shows only an ellipsis and the last 4 characters", () => {
  const masked = maskKey(KEY_A);
  assert.equal(masked, "…1111");
  assert.ok(!masked.includes(KEY_A.slice(0, 12)));
  assert.equal(maskKey(`  ${KEY_A}  `), "…1111", "surrounding whitespace is trimmed first");
});

test("maskKey reveals nothing for empty or very short keys", () => {
  assert.equal(maskKey(""), "");
  assert.equal(maskKey(undefined), "");
  assert.equal(maskKey("abc1234"), "…");
});

test("loadKeys reads slots 1-3, trims, skips empty, keeps slot ids", () => {
  assert.deepEqual(KEY_ENV_NAMES, ["SCRAPER_API_KEY", "SCRAPER_API_KEY_2", "SCRAPER_API_KEY_3"]);
  assert.deepEqual(loadKeys({}), []);
  assert.deepEqual(loadKeys({ SCRAPER_API_KEY: `  ${KEY_A} ` }), [{ id: 1, key: KEY_A }]);
  assert.deepEqual(loadKeys({ SCRAPER_API_KEY: KEY_A, SCRAPER_API_KEY_3: KEY_B }), [
    { id: 1, key: KEY_A },
    { id: 3, key: KEY_B },
  ]);
  assert.deepEqual(loadKeys({ SCRAPER_API_KEY: "", SCRAPER_API_KEY_2: "   " }), []);
});

test("redactKeys masks api_key= values (the node-fetch error shape)", () => {
  const msg = `request to https://api.scraperapi.com/?api_key=${KEY_A}&url=https%3A%2F%2Fx.com failed, reason: ETIMEDOUT`;
  const out = redactKeys(msg, []);
  assert.ok(!out.includes(KEY_A));
  assert.ok(out.includes("api_key=***"));
  assert.ok(out.includes("ETIMEDOUT"), "the rest of the message is kept");
});

test("redactKeys masks a literal key value even without the api_key= prefix", () => {
  const out = redactKeys(`token ${KEY_A} and again ${KEY_A}; other ${KEY_B}`, [KEY_A, KEY_B]);
  assert.ok(!out.includes(KEY_A));
  assert.ok(!out.includes(KEY_B));
  assert.equal(out, "token *** and again ***; other ***");
});

test("redactKeys defaults to the keys in the environment", () => {
  const saved = { a: process.env.SCRAPER_API_KEY, b: process.env.SCRAPER_API_KEY_2 };
  process.env.SCRAPER_API_KEY = KEY_A;
  process.env.SCRAPER_API_KEY_2 = KEY_B;
  try {
    const out = redactKeys(`one ${KEY_A} two ${KEY_B}`);
    assert.ok(!out.includes(KEY_A) && !out.includes(KEY_B));
  } finally {
    if (saved.a === undefined) delete process.env.SCRAPER_API_KEY; else process.env.SCRAPER_API_KEY = saved.a;
    if (saved.b === undefined) delete process.env.SCRAPER_API_KEY_2; else process.env.SCRAPER_API_KEY_2 = saved.b;
  }
});

test("redactKeys ignores tiny placeholder values and handles non-strings", () => {
  assert.equal(redactKeys("a b c abc", ["a", "abc"]), "a b c abc");
  assert.equal(redactKeys(undefined, []), "");
  assert.equal(redactKeys(null, []), "");
  assert.equal(redactKeys(42, []), "42");
});

test("createLegacyKeySession wraps only SCRAPER_API_KEY, trimmed", () => {
  assert.deepEqual(createLegacyKeySession({ SCRAPER_API_KEY: `  ${KEY_A}  ` }).current(), { id: 1, key: KEY_A });
  assert.equal(createLegacyKeySession({}).current(), null);
  assert.equal(createLegacyKeySession({ SCRAPER_API_KEY: "   " }).current(), null);
  assert.equal(createLegacyKeySession({ SCRAPER_API_KEY_2: KEY_B }).current(), null, "slot 2 is not used in the legacy session");
});
