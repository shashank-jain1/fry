import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyEdit, editFile, ToolError } from "../src/edit.js";

const edit = (content, oldStr, newStr, all = false) => applyEdit(content, oldStr, newStr, all, "f.md").text;

test("an exact match is replaced", () => {
  assert.equal(edit("a\nb\nc\n", "b", "B"), "a\nB\nc\n");
  assert.equal(edit("x x x", "x", "y", true), "y y y");
});

test("several matches are refused, with their lines", () => {
  assert.throws(() => edit("one\ntwo\none\n", "one", "1"), (e) => e instanceof ToolError && /2 places in f\.md \(lines 1, 3\)/.test(e.message));
});

test("typographic characters match as they are typed", () => {
  assert.equal(edit("He said “no”.\nThen he left.\n", 'He said "no".', "He agreed."), "He agreed.\nThen he left.\n");
  assert.equal(edit("Really?\nWait… what?", "Wait... what?", "Fine."), "Really?\nFine.");
  assert.equal(edit("Tea — or coffee", "Tea -- or coffee", "Water"), "Water");
});

test("lines match whatever their indentation, and the new text follows it", () => {
  assert.equal(edit("if (a) {\n    go();\n    stop();\n}\n", "go();\nstop();", "run();\nrest();"), "if (a) {\n    run();\n    rest();\n}\n");
});

test("a miss names the closest line", () => {
  assert.throws(() => edit("alpha\nthe quick brown fox\nomega\n", "the quick brown dog", "x"), /closest line is 2/);
});

test("CRLF files stay CRLF", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edit-"));
  try {
    const path = join(dir, "a.txt");
    await writeFile(path, "one\r\ntwo\r\nthree\r\n");
    const result = await editFile(path, { path, old_string: "one\ntwo", new_string: "1\n2" });
    assert.equal(await readFile(path, "utf8"), "1\r\n2\r\nthree\r\n");
    assert.match(result.content, /1 replacement \(\+2 −2\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
