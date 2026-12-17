"use strict";
// Test helper (not a test file): replaces modules in require.cache BEFORE the code under test
// loads them. Used so webhook.js / callbacks.js can run without Firebase, Telegram, sharp or
// the real .env (routing/lib/firebase.js and routing/lib/env.js read it when they are loaded).
//
// Every stubbed module must be registered before the first require of anything that uses it.

const Module = require("module");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

/** Registers `exports` as the module at `rel` (repo-relative, e.g. "routing/lib/firebase.js"). */
function stubModule(rel, exports) {
  const file = require.resolve(path.join(ROOT, rel));
  put(file, exports);
}

/** Same, for a package name such as "@vercel/functions". */
function stubPackage(name, exports) {
  put(require.resolve(name), exports);
}

function put(file, exports) {
  const m = new Module(file);
  m.filename = file;
  m.loaded = true;
  m.exports = exports;
  require.cache[file] = m;
}

/** Drops a real module from the cache so the next require loads a fresh copy. */
function forget(rel) {
  delete require.cache[require.resolve(path.join(ROOT, rel))];
}

module.exports = { ROOT, stubModule, stubPackage, forget };
