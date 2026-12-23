import assert from "node:assert/strict";
import { test } from "node:test";
import { Document } from "../src/document.js";
import { joinLines, splitLines } from "../src/lines.js";
import { find, resultList } from "../src/search.js";
import { stats } from "../src/stats.js";
import { page } from "../src/viewer.js";

const code = "let a = 1;\n\tlet b = 2;\nrun(a, b);\n";

test("lines", () => {
  assert.deepEqual(splitLines("a\n\nb\n"), ["a", "", "b"]);
  assert.deepEqual(splitLines("a\nb"), ["a", "b"]);
  assert.deepEqual(splitLines(""), []);
  assert.equal(joinLines(["a", "b"]), "a\nb\n");
  assert.equal(joinLines(["a", "b"], false), "a\nb");
});

test("a page", () => {
  assert.deepEqual(page(code), ["1  let a = 1;", "2      let b = 2;", "3  run(a, b);"]);
  assert.deepEqual(page(code, { top: 3, height: 1 }), ["3  run(a, b);"]);
  assert.deepEqual(page("bell\x07 and escape\x1b[0m\n"), ["1  bell^G and escape^[[0m"]);
  assert.deepEqual(page("0123456789\n", { width: 10 }), ["1  012345…"]);
});

test("search", () => {
  assert.deepEqual(find(code, "let \\w"), [
    { line: 1, column: 1, offset: 0, match: "let a" },
    { line: 2, column: 2, offset: 12, match: "let b" },
  ]);
  assert.deepEqual(resultList([{ name: "a.js", text: code }], "2;$"), ["a.js:2: let b = 2;"]);
});

test("a document", () => {
  const doc = new Document("a.js", code);
  doc.replace(3, "run(b, a);");
  doc.insert(0, "// new");
  doc.remove(2);
  assert.equal(doc.text, "// new\n\tlet b = 2;\nrun(b, a);\n");
  assert.equal(doc.changed, true);
});

test("a patch", () => {
  const doc = new Document("a.txt", "1\n2\n3\n4\n5\n6");
  doc.replace(5, "five");
  assert.equal(doc.patch(), "--- a/a.txt\n+++ b/a.txt\n@@ -2,5 +2,5 @@\n 2\n 3\n 4\n-5\n+five\n 6\n\\ No newline at end of file\n");
});

test("the status line", () => {
  assert.equal(stats(code), "3 lines, 34 characters, longest 11");
  assert.equal(stats("ab"), "1 line, 2 characters, longest 2");
});
