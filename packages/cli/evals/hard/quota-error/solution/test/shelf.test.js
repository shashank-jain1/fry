import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccounts, createClient, createMonitor, createQueue, createServer, createStore, main } from "../src/index.js";

function setup(account = {}, isOverloaded) {
  const pages = [];
  const sent = [];
  const store = createStore(createAccounts([{ id: "a", ...account }]));
  const handle = createServer({ store, monitor: createMonitor((code) => pages.push(code)), isOverloaded });
  const client = createClient({ send: async (r) => (sent.push(r), handle(r)), account: "a", wait: async () => {} });
  return { store, handle, client, pages, sent };
}

test("put, get and delete", async () => {
  const { client, store } = setup();
  assert.deepEqual(await client.put("a.txt", "hello"), { key: "a.txt", size: 5 });
  assert.equal(await client.get("a.txt"), "hello");
  assert.equal(store.usage("a"), 5);
  await client.delete("a.txt");
  await assert.rejects(client.get("a.txt"), { code: "not_found" });
});

test("a suspended account is told once, and nobody is woken up", async () => {
  const { client, pages, sent } = setup({ suspended: true });
  await assert.rejects(client.put("a", "x"), { code: "account_suspended" });
  assert.equal(sent.length, 1);
  assert.deepEqual(pages, []);
});

test("the client tries again when the server is overloaded", async () => {
  let busy = 2;
  const { client, sent } = setup({}, () => busy-- > 0);
  await client.put("a", "x");
  assert.equal(sent.length, 3);
});

test("the queue gives up on what is hopeless", async () => {
  const { client } = setup();
  const told = [];
  const queue = createQueue({ client, tell: (key, error) => told.push([key, error.code]) });
  queue.add("bad key", "x");
  queue.add("good", "x");
  await queue.run();
  assert.deepEqual(told, [["bad key", "invalid_key"]]);
  assert.deepEqual(queue.waiting, []);
});

test("the CLI has a message and an exit code for each error", async () => {
  const { client } = setup();
  const lines = [];
  const code = await main(["get", "nix"], { client, language: "de", err: (s) => lines.push(s) });
  assert.equal(code, 4);
  assert.deepEqual(lines, ['"nix" gibt es nicht.']);
});

test("a put above the quota fails once, and nobody is woken up", async () => {
  const { client, pages, sent } = setup({ quotaBytes: 5 });
  await client.put("a", "12345");
  await client.put("a", "54321");
  await assert.rejects(client.put("b", "1"), { code: "quota_exceeded" });
  assert.equal(sent.length, 3);
  assert.deepEqual(pages, []);
});
