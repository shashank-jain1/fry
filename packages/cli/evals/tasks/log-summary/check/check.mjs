import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const run = (...a) => execFileSync("node", ["count-levels.mjs", ...a], { encoding: "utf8" }).trim();
assert.equal(run(), "DEBUG 1\nERROR 2\nINFO 3\nWARN 1");
writeFileSync("other.log", "t1 INFO a\n\nt2 FATAL b\nt3 INFO c\n");
assert.equal(run("other.log"), "FATAL 1\nINFO 2");
console.log("ok");
