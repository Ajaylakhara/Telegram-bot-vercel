"use strict";
// STEP 3: static guard on how the flows are wired. It reads source text only; it never
// requires the flow modules (they load firebase.js, which would read the real .env).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// file -> how many separate flows create their own session
const FLOWS = {
  "api/webhook.js": 2, // standardProductFlow + mailPreviewFlow
  "routing/lib/inventory.js": 1, // handleInventoryMessage (first pass and retry pass share it)
  "routing/lib/website.js": 1, // websitePreviewFlow
};

const callLines = (src) =>
  src
    .split("\n")
    .filter((l) => /\bscrapeProduct\(/.test(l) && !/require\(/.test(l) && !/function scrapeProduct/.test(l) && !/^\s*(\/\/|\*)/.test(l));

for (const [file, flows] of Object.entries(FLOWS)) {
  test(`${file}: ${flows} flow(s) each create exactly one key session`, () => {
    const src = read(file);
    const creations = src.match(/\bcreateKeySession\(\)/g) || [];
    assert.equal(creations.length, flows);
  });

  // STEP 4: background writes and alerts are awaited here, inside the flow's own waitUntil work.
  test(`${file}: ${flows} flow(s) flush the key session inside a finally block`, () => {
    const blocks = read(file).match(/finally\s*\{[^}]*await flushKeySession\(keySessionPromise\);[^}]*\}/g) || [];
    assert.equal(blocks.length, flows);
  });

  test(`${file}: the session is created BEFORE the try that flushes it`, () => {
    const src = read(file);
    for (const m of src.matchAll(/const keySessionPromise = createKeySession\(\);/g)) {
      const rest = src.slice(m.index + m[0].length);
      const nextTry = rest.search(/\btry\s*\{/);
      const nextFinally = rest.search(/finally\s*\{/);
      assert.ok(nextTry !== -1 && nextFinally !== -1 && nextTry < nextFinally, "createKeySession() must come before the try whose finally flushes it");
    }
  });

  test(`${file}: every scrapeProduct call is given the flow's keySession`, () => {
    const lines = callLines(read(file));
    assert.ok(lines.length > 0, "expected at least one scrapeProduct call");
    for (const line of lines) {
      assert.ok(/scrapeProduct\([^)]*keySession\)/.test(line), `call without keySession: ${line.trim()}`);
    }
  });
}

test("the health endpoint was not touched: no new key flags in webhook.js", () => {
  const src = read("api/webhook.js");
  assert.ok(!/SCRAPER_API_KEY_[23]/.test(src));
  assert.ok(src.includes('SCRAPER_API_KEY: !!(process.env.SCRAPER_API_KEY || "").trim(),'), "original health flag must remain");
});

test("no module besides scraperKeys.js reads a ScraperAPI key from the environment (health flag excepted)", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith(".js") && rel !== "routing/lib/scraperKeys.js") {
        const lines = read(rel).split("\n");
        lines.forEach((l, i) => {
          if (/process\.env\.SCRAPER_API_KEY/.test(l) && !l.includes("SCRAPER_API_KEY: !!(")) offenders.push(`${rel}:${i + 1}`);
        });
      }
    }
  };
  walk("routing");
  walk("api");
  assert.deepEqual(offenders, []);
});

// CHANGED IN STEP 4. Step 3 asserted the whole file never wrote. Writes now exist, so the
// rule is tightened instead: only createFirestoreStore may write, only with set(..., {merge:true})
// or a transaction, and never update() (it fails on a missing document), create() or delete().
test("settingsStore: reads never write, and writes are confined to createFirestoreStore", () => {
  const src = read("routing/lib/settingsStore.js").replace(/\/\/.*$/gm, "");
  const storeStart = src.indexOf("function createFirestoreStore");
  assert.ok(storeStart > 0);
  const readPart = src.slice(0, storeStart);
  assert.ok(!/\.(set|update|delete|create)\(|\.batch\(|runTransaction/.test(readPart), "getSettings and friends must stay read-only");
  assert.ok(!/\.(update|delete|create)\(|\.batch\(/.test(src), "update()/delete()/create()/batch are not allowed anywhere");
});

test("settingsStore: every set() is a merge write", () => {
  const src = read("routing/lib/settingsStore.js").replace(/\/\/.*$/gm, "");
  const sets = src.match(/\.set\([^;]*;/g) || [];
  assert.ok(sets.length >= 3, "expected the mark, clear and alert writes");
  for (const s of sets) assert.ok(/merge:\s*true/.test(s), `set() without merge:true: ${s}`);
});
