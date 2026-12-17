import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { DEFAULTS } = await import(new URL("../options.mjs", import.meta.url));
const readme = readFileSync("README.md", "utf8");
const table = readme.split("## Options")[1]?.split("## ")[0] ?? "";
for (const [k, v] of Object.entries(DEFAULTS)) {
  const row = table.split("\n").find((l) => l.includes(k));
  assert.ok(row, `no row for ${k}`);
  assert.ok(row.includes(String(v)), `row for ${k} lacks ${v}`);
}
assert.ok(!/\|\s*timeout\s*\|/.test(table), "the stale timeout row is still there");
assert.ok(readme.includes("A tiny HTTP client.") && readme.includes("## Licence"), "the rest of the README changed");
console.log("ok");
