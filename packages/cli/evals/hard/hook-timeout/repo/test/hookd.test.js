import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ConfigError, parseConfig } from "../src/config.js";
import { createRunner } from "../src/runner.js";

const parse = (value) => parseConfig(JSON.stringify({ folder: "x", ...value }));

test("the example is a good config", () => {
  const config = parseConfig(readFileSync(new URL("../examples/site.json", import.meta.url), "utf8"));
  assert.equal(config.pollMs, 500);
  assert.deepEqual(config.hooks.map((h) => h.retries), [1, 1, 3]);
});

test("mistakes are told with their place", () => {
  assert.throws(() => parse({ hooks: [{ on: "start", run: "a", retries: -1 }] }), (e) => e instanceof ConfigError && e.message.startsWith("hooks[0].retries"));
  assert.throws(() => parse({ hookDefaults: { run: "a" } }), ConfigError);
});

test("retries, and stopping after a failure", async () => {
  const codes = { a: [1, 0], b: [1], c: [0] };
  const ran = [];
  const { hooks } = parse({ hooks: [{ on: "start", run: "a", retries: 1 }, { on: "start", run: "b", onFailure: "stop" }, { on: "start", run: "c" }] });
  const runner = createRunner({ folder: "x", hooks }, { log() {}, exec: async (command) => (ran.push(command), { code: codes[command].shift(), timedOut: false }) });
  assert.equal(await runner.run("start"), false);
  assert.deepEqual(ran, ["a", "a", "b"]);
});
