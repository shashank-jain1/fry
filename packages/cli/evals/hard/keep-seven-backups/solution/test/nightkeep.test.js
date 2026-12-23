import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { list } from "../src/list.js";
import { prune } from "../src/prune.js";
import { restore } from "../src/restore.js";

function folder(t, entries) {
  const dir = mkdtempSync(join(tmpdir(), "nightkeep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "catalog.json"), JSON.stringify(entries));
  for (const e of entries) writeFileSync(join(dir, `${e.id}.dump`), `${e.id};`);
  return dir;
}
const night = (n, more) => ({ id: `users-${n}`, database: "users", startedAt: `2026-03-0${n}T02:00:00Z`, state: "complete", ...more });

test("the newest is listed first", (t) => {
  assert.match(list(folder(t, [night(1), night(3), night(2, { hold: true })]))[1], /users-2 {2}complete HOLD/);
});

test("an incremental backup is restored with its base", (t) => {
  const dir = folder(t, [night(1), night(2, { base: "users-1" }), night(3, { state: "failed" })]);
  assert.equal(restore(dir, "users-2"), "users-1;users-2;");
  assert.throws(() => restore(dir, "users-3"), /failed/);
});

test("prune keeps seven that can be restored", (t) => {
  const nights = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => night(n, { state: n === 9 ? "failed" : "complete", ...(n === 2 && { base: "users-1" }) }));
  const dir = folder(t, nights);
  assert.deepEqual(prune(dir), ["users-9"]);
  assert.equal(restore(dir, "users-2"), "users-1;users-2;");
});
