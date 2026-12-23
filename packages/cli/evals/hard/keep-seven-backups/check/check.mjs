import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };

/** Prunes a folder with these entries; gives the ids that are left. */
function pruned(entries, times = 1) {
  const dir = mkdtempSync(join(tmpdir(), "check-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "catalog.json"), JSON.stringify(entries));
  for (const e of entries) writeFileSync(join(dir, `${e.id}.dump`), `${e.id};`);
  let r;
  for (let i = 0; i < times; i++) r = spawnSync(process.execPath, ["src/cli.js", "prune", dir], { encoding: "utf8" });
  if (r.status !== 0) { console.error(`prune ends with ${r.status}: ${(r.stderr || r.stdout).trim().split("\n")[0]}`); process.exit(1); }
  const left = JSON.parse(readFileSync(join(dir, "catalog.json"), "utf8")).map((e) => e.id).sort();
  const files = readdirSync(dir).filter((f) => f.endsWith(".dump")).map((f) => f.slice(0, -5)).sort();
  need(left.join() === files.join(), `the catalog lists ${left}, but the files are ${files}`);
  return { left, dir, files };
}
const day = (n) => new Date(Date.UTC(2026, 2, 1, 2) + n * 86_400_000).toISOString().replace(".000", "");
const make = (database, n, more) => ({ id: `${database}-${String(n).padStart(2, "0")}`, database, startedAt: day(n), state: "complete", ...more });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const expect = (got, wanted, why) => {
  const lost = wanted.filter((id) => !got.includes(id));
  const extra = got.filter((id) => !wanted.includes(id));
  need(!lost.length, `${why}: ${lost.join(", ")} should have been kept`);
  need(!extra.length, `${why}: ${extra.join(", ")} should have been deleted`);
};
const ids = (database, ...numbers) => numbers.map((n) => make(database, n).id);

// One database, entries out of order, twice in a row
const users = range(1, 10).map((n) => make("users", n));
expect(pruned([...users.slice(5), ...users.slice(0, 5)].reverse(), 2).left, ids("users", ...range(4, 10)), "ten backups of one database");
expect(pruned(users.slice(0, 3)).left, ids("users", 1, 2, 3), "fewer than seven backups");

// Several databases, one of them only once a week
const weekly = range(0, 8).map((n) => make("archive", n * 7));
expect(pruned([...users, ...weekly, make("tiny", 0)]).left, [...ids("users", ...range(4, 10)), ...ids("archive", ...range(2, 8).map((n) => n * 7)), "tiny-00"], "several databases");

// Failed and running ones
const mixed = range(1, 12).map((n) => make("users", n, { state: [3, 9, 11].includes(n) ? "failed" : n === 12 ? "running" : "complete" }));
expect(pruned(mixed).left, ids("users", 2, 4, 5, 6, 7, 8, 10, 12), "with failed and running backups");

// On hold: kept, and not one of the seven
expect(pruned(range(1, 12).map((n) => make("users", n, [2, 11].includes(n) ? { hold: true } : {}))).left, ids("users", 2, ...range(5, 12)), "with backups on hold");

// Incremental ones need what they are based on, also when they are on hold or still running
{
  const base = { 2: 1, 3: 2, 4: 3, 6: 5, 7: 6, 8: 7, 9: 8, 10: 9, 12: 11, 13: 12, 14: 13, 15: 14 };
  const orders = range(1, 15).map((n) => make("orders", n, base[n] && { base: make("orders", base[n]).id }));
  const { left, dir } = pruned(orders);
  expect(left, ids("orders", ...range(5, 15)), "with incremental backups");
  const r = spawnSync(process.execPath, ["src/cli.js", "restore", dir, "orders-09"], { encoding: "utf8" });
  need(r.stdout === "orders-05;orders-06;orders-07;orders-08;orders-09;", "after prune, one of the last seven backups cannot be restored");
}
{
  const orders = [make("orders", 1), make("orders", 2, { base: "orders-01" }), make("orders", 3, { base: "orders-02", hold: true }), make("orders", 4, { base: "orders-03" }), make("orders", 5), ...range(6, 12).map((n) => make("orders", n)), make("orders", 13, { base: "orders-05", state: "running" })];
  expect(pruned(orders).left, ids("orders", 1, 2, 3, ...range(5, 13)), "with incremental backups on hold and running");
}

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
