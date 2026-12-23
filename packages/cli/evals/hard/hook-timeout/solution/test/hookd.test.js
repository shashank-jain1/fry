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

test("a timeout is in seconds, for each try, and 0 is none", async () => {
  const { hooks } = parse({ hookDefaults: { timeout: 1.5 }, hooks: [{ on: "start", run: "a", retries: 1 }, { on: "start", run: "b", timeout: 0 }] });
  const given = [];
  const lines = [];
  const runner = createRunner({ folder: "x", hooks }, { log: (s) => lines.push(s), exec: async (_, o) => (given.push(o.timeoutMs), { code: null, timedOut: true }) });
  await runner.run("start");
  assert.deepEqual(given, [1500, 1500, undefined]);
  assert.match(lines[0], /timed out/);
});
