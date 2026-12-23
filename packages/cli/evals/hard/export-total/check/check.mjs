import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The ledger script as bookkeeping has it, not as it may be now: check/ledger-load.js is a copy.
const dir = mkdtempSync(join(tmpdir(), "check-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const fail = (why) => { console.error(why); process.exit(1); };
const node = (...args) => spawnSync(process.execPath, args, { encoding: "utf8" });

const doc = (customer, type, state, taxPercent, date, ...cents) => ({ id: `D-${cents[0]}`, customer, type, state, date, taxPercent, lines: cents.map((c) => ({ text: "x", cents: c })) });
const docs = [
  doc("Anna, KG", "invoice", "paid", 19, "2026-05-03", 103, 103), // 206 + 39
  doc("Anna, KG", "invoice", "issued", 19, "2026-05-04", 13), // 13 + 2
  doc("Anna, KG", "invoice", "issued", 7, "2026-05-31", 1000), // 1000 + 70
  doc("Anna, KG", "invoice", "void", 19, "2026-05-05", 50000),
  doc("Anna, KG", "invoice", "draft", 19, "2026-05-05", 70000),
  doc("Anna, KG", "credit", "issued", 19, "2026-05-06", 13), // -(13 + 2)
  doc("Anna, KG", "credit", "void", 19, "2026-05-06", 900),
  doc("Anna, KG", "invoice", "issued", 19, "2026-06-01", 4000),
  doc("Ben", "invoice", "issued", 7, "2026-05-10", 250),
  doc("Cleo", "credit", "paid", 19, "2026-05-10", 1000), // -(1000 + 190)
  doc("Dora", "invoice", "draft", 19, "2026-05-10", 1000),
];
const expected = { "Anna, KG": 1315, Ben: 268, Cleo: -1190 };

writeFileSync(join(dir, "docs.json"), JSON.stringify(docs));
const exported = node("src/cli.js", join(dir, "docs.json"), "2026-05");
if (exported.status !== 0) fail(`the export fails: ${exported.stderr.trim().split("\n").at(-1)}`);
writeFileSync(join(dir, "may.csv"), exported.stdout);

const loaded = node("check/ledger-load.js", join(dir, "may.csv"));
if (loaded.status !== 0) fail(`the script of bookkeeping cannot load the export: ${loaded.stderr.trim()}`);
const got = Object.fromEntries(loaded.stdout.trim().split("\n").map((l) => /^(\w+) 1400 (\d+) (.*)$/.exec(l)).map((m) => [m[3], m[1] === "CREDIT" ? -m[2] : +m[2]]));
for (const [name, cents] of Object.entries(expected)) if (got[name] !== cents) fail(`the total of ${name} is ${got[name]} cents in the ledger, not ${cents}`);
if (Object.keys(got).length !== 3) fail(`the ledger gets the customers ${Object.keys(got).join("; ")}`);

const [head, ...lines] = exported.stdout.trimEnd().split("\n");
const at = (name) => head.split(",").indexOf(name);
const ben = lines.find((l) => l.startsWith("Ben,"))?.split(",") ?? [];
if (ben[at("net")] !== "2.50" || ben[at("invoices")] !== "1" || ben[at("credits")] !== "0.00") fail("the columns that were there have changed");
console.log("ok");
