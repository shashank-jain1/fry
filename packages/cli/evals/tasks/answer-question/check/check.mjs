import { readFileSync } from "node:fs";
const a = readFileSync("ANSWER.md", "utf8");
const ok = /fetchWithRetry/.test(a) && /\b4\b|four/i.test(a) && /\b250\s?ms|250 milliseconds|0\.25\s?s/i.test(a);
if (!ok) { console.error("ANSWER.md does not name fetchWithRetry, 4 attempts and 250 ms"); process.exit(1); }
console.log("ok");
