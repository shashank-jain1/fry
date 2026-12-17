import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
const run = (...a) => execFileSync("node", ["cli.mjs", ...a], { encoding: "utf8" }).trim();
assert.equal(run("--shout", "--name", "ada"), "HELLO, ADA!");
assert.equal(run("--name", "ada", "--shout"), "HELLO, ADA!");
assert.equal(run("--name", "ada"), "Hello, ada!");
assert.equal(run(), "Hello, world!");
assert.match(run("--help"), /--shout/);
console.log("ok");
