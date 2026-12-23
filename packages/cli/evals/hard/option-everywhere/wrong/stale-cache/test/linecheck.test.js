import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/main.js";

function run(t, files, argv, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "linecheck-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), typeof text === "object" && !Buffer.isBuffer(text) ? JSON.stringify(text) : text);
  const out = [];
  const err = [];
  const code = main(argv, env, dir, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("finds a long line", (t) => {
  const r = run(t, { "a.txt": "x".repeat(101) }, ["a.txt"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /a\.txt:1 101 characters/);
});

test("a flag beats the environment, which beats the config file", (t) => {
  const files = { "a.txt": "x".repeat(30), "linecheck.config.json": { maxLineLength: 10 } };
  assert.equal(run(t, files, ["a.txt"]).code, 1);
  assert.equal(run(t, files, ["a.txt"], { LINECHECK_MAX_LINE_LENGTH: "40" }).code, 0);
  assert.equal(run(t, files, ["a.txt", "--max-line-length=20"], { LINECHECK_MAX_LINE_LENGTH: "40" }).code, 1);
});

test("an override counts for the files it names", (t) => {
  const files = { "a.txt": "x".repeat(30), "b.md": "x".repeat(30), "linecheck.config.json": { maxLineLength: 10, overrides: [{ files: "*.md", maxLineLength: 50 }] } };
  assert.equal(run(t, files, ["a.txt"]).code, 1);
  assert.equal(run(t, files, ["b.md"]).code, 0);
});

test("a binary file is skipped", (t) => {
  const r = run(t, { "a.bin": Buffer.from([0, 9, 9]) }, ["a.bin"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /skipped a\.bin \(binary\)/);
});

test("wrong values end with exit code 2", (t) => {
  assert.equal(run(t, { "a.txt": "" }, ["a.txt", "--cache-limit", "lots"]).code, 2);
  assert.equal(run(t, { "a.txt": "", "linecheck.config.json": { maxLine: 3 } }, ["a.txt"]).code, 2);
});

test("a file above maxFileSize is skipped", (t) => {
  const files = { "a.txt": "\t".repeat(2000) };
  assert.equal(run(t, files, ["a.txt"]).code, 1);
  const r = run(t, files, ["a.txt", "--max-file-size", "1kb"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /skipped a\.txt/);
  assert.equal(run(t, { ...files, "linecheck.config.json": { overrides: [{ files: "*.txt", maxFileSize: "1kb" }] } }, ["a.txt"]).code, 0);
});
