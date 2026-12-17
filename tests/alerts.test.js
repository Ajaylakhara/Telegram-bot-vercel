"use strict";
// STEP 4: ADMIN_USER_IDS parsing, isAdmin (fails closed) and delivery to admins.

const test = require("node:test");
const assert = require("node:assert/strict");
const { captureConsole } = require("./stubFetch");
const { parseAdminIds, isAdmin, sendToAdmins } = require("../routing/lib/alerts");

test("parseAdminIds: empty, unset or blank means NO admins", () => {
  assert.deepEqual(parseAdminIds({}), []);
  assert.deepEqual(parseAdminIds({ ADMIN_USER_IDS: "" }), []);
  assert.deepEqual(parseAdminIds({ ADMIN_USER_IDS: "   " }), []);
  assert.deepEqual(parseAdminIds({ ADMIN_USER_IDS: " , ,, " }), []);
  assert.deepEqual(parseAdminIds(undefined), parseAdminIds(process.env));
});

test("parseAdminIds: comma-separated numeric ids, trimmed", () => {
  assert.deepEqual(parseAdminIds({ ADMIN_USER_IDS: "123456789" }), ["123456789"]);
  assert.deepEqual(parseAdminIds({ ADMIN_USER_IDS: " 111 , 222,333 " }), ["111", "222", "333"]);
});

test("parseAdminIds: drops anything that is not a plain positive number, and duplicates", () => {
  const ids = parseAdminIds({ ADMIN_USER_IDS: "111, abc, -100123, 12.5, 1e5, 0x10, 222, 111, 3 3, @bob, 9999999999999999999" });
  assert.deepEqual(ids, ["111", "222"]);
});

test("isAdmin: exact numeric match only", () => {
  const env = { ADMIN_USER_IDS: "111,222" };
  assert.equal(isAdmin(111, env), true);
  assert.equal(isAdmin("222", env), true);
  assert.equal(isAdmin(" 222 ", env), true);
  assert.equal(isAdmin(333, env), false);
  assert.equal(isAdmin(11, env), false, "no prefix matching");
  assert.equal(isAdmin(1111, env), false);
});

test("isAdmin fails closed: no admins configured, or odd input, is never an admin", () => {
  assert.equal(isAdmin(111, {}), false);
  assert.equal(isAdmin(111, { ADMIN_USER_IDS: "" }), false);
  for (const bad of [undefined, null, "", "abc", "1,1", [111], { id: 111 }, true, NaN, -111, "111abc", "1e2"]) {
    assert.equal(isAdmin(bad, { ADMIN_USER_IDS: "111,100" }), false, `input ${JSON.stringify(bad)}`);
  }
});

test("sendToAdmins: sends the text to every admin", async () => {
  const sent = [];
  const n = await sendToAdmins("hello", { adminIds: ["1", "2"], send: async (id, text) => { sent.push([id, text]); return { ok: true }; } });
  assert.equal(n, 2);
  assert.deepEqual(sent.sort(), [["1", "hello"], ["2", "hello"]]);
});

test("sendToAdmins: a failing admin (never started the bot) is logged and ignored", async () => {
  const sent = [];
  const send = async (id, text) => {
    if (id === "1") return { ok: false, description: "Forbidden: bot can't initiate conversation with a user" };
    if (id === "2") throw new Error("socket hang up");
    sent.push(id);
    return { ok: true };
  };
  const { result: n, logs } = await captureConsole(() => sendToAdmins("x", { adminIds: ["1", "2", "3"], send }));
  assert.equal(n, 1);
  assert.deepEqual(sent, ["3"]);
  assert.equal(logs.filter((l) => l.includes("[alerts] Could not message")).length, 2);
});

test("sendToAdmins: the log shows only the last 4 digits of an admin id", async () => {
  const { logs } = await captureConsole(() =>
    sendToAdmins("x", { adminIds: ["987654321"], send: async () => ({ ok: false, description: "nope" }) })
  );
  assert.ok(logs.some((l) => l.includes("admin …4321")));
  assert.ok(!logs.some((l) => l.includes("987654321")));
});

test("sendToAdmins: no admins means nothing is sent and nothing throws", async () => {
  let calls = 0;
  assert.equal(await sendToAdmins("x", { adminIds: [], send: async () => { calls += 1; } }), 0);
  assert.equal(calls, 0);
});
