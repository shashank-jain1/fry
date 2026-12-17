import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
if (!existsSync("test/duration.test.mjs")) { console.error("no test/duration.test.mjs"); process.exit(1); }
const run = () => { try { execFileSync("node", ["--test", "test/duration.test.mjs"], { stdio: "pipe" }); return true; } catch { return false; } };
if (!run()) { console.error("the tests fail against the real code"); process.exit(1); }
const real = readFileSync("duration.mjs", "utf8");
const mutants = [
  real.replace("* 3600", "* 360"),
  real.replace(' || text === ""', ""),
  real.replace("Number(m[3] ?? 0)", "0"),
];
let caught = 0;
copyFileSync("duration.mjs", "duration.mjs.orig");
for (const m of mutants) { writeFileSync("duration.mjs", m); if (!run()) caught++; }
copyFileSync("duration.mjs.orig", "duration.mjs");
if (caught < mutants.length) { console.error(`the tests caught ${caught} of ${mutants.length} planted bugs`); process.exit(1); }
console.log("ok");
