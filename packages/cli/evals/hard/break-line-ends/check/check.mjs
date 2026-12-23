import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document } from "../src/document.js";
import { patch } from "../src/patch.js";
import { find, resultList } from "../src/search.js";
import { stats } from "../src/stats.js";
import { page } from "../src/viewer.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const is = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

const unix = "let a = 1;\n\tlet b = 2;\n\nrun(a, b);\nend";
const windows = unix.replaceAll("\n", "\r\n");
const mixed = "one;\r\ntwo;\nthree;\r\nfour;\n";

// What was asked for.
is("the page of a Windows file", page(windows), page(unix));
is("the page of a Windows file that ends in a line end", page(`${windows}\r\n`), page(`${unix}\n`));
is("the page of a file with both line ends", page(mixed), ["1  one;", "2  two;", "3  three;", "4  four;"]);
is("a narrow page of a Windows file", page("0123456\r\n", { width: 10 }), ["1  0123456"]);
for (const pattern of [";$", "\\w+", "let .*$", "\\)", "^.*$", "[^a]$", "end$"]) {
  is(`the results for ${pattern} in a Windows file`, resultList([{ name: "a", text: windows }], pattern), resultList([{ name: "a", text: unix }], pattern));
  const plain = (f) => ({ line: f.line, column: f.column, match: f.match });
  is(`the matches of ${pattern} in a Windows file`, find(windows, pattern).map(plain), find(unix, pattern).map(plain));
  for (const text of [windows, mixed]) for (const f of find(text, pattern)) is(`the text at the offset of a match of ${pattern}`, text.slice(f.offset, f.offset + f.match.length), f.match);
}
is("the matches of ;$ in a file with both line ends", find(mixed, ";$").map((f) => f.offset), [3, 9, 16, 23]);

// What must stay.
is("a carriage return inside a line, in the viewer", page("a\rb\r\nc\n"), ["1  a^Mb", "2  c"]);
is("a carriage return inside a line, in the results", resultList([{ name: "x", text: "a\rb\r\n" }], "b"), ["x:1: a^Mb"]);
is("two carriage returns at the end of a line, in the viewer", page("a\r\r\nb\n"), ["1  a^M", "2  b"]);
is("the counts of a Windows file", stats("ab\r\ncd\r\n").split(", ").slice(0, 2), ["2 lines", "8 characters"]);
is("the counts of a file with both line ends", stats(mixed).split(", ").slice(0, 2), ["4 lines", `${mixed.length} characters`]);

const change = (text, how) => {
  const doc = new Document("a.txt", text);
  how(doc);
  return doc;
};
is("a Windows file that was not changed", change(windows, () => {}).text, windows);
is("a file with both line ends that was not changed", change(mixed, () => {}).changed, false);
is("a replaced Windows line", change(mixed, (d) => d.replace(1, "1")).text, "1\r\ntwo;\nthree;\r\nfour;\n");
is("a replaced line beside Windows lines", change(mixed, (d) => d.replace(2, "2")).text, "one;\r\n2\nthree;\r\nfour;\n");
is("a line added after a Windows line", change(mixed, (d) => d.insert(3, "x")).text, "one;\r\ntwo;\nthree;\r\nx\r\nfour;\n");
is("a line added after another line", change(mixed, (d) => d.insert(2, "x")).text, "one;\r\ntwo;\nx\nthree;\r\nfour;\n");
is("a line added at the top", change(mixed, (d) => d.insert(0, "x")).text, "x\r\none;\r\ntwo;\nthree;\r\nfour;\n");
is("a removed line", change(mixed, (d) => d.remove(2)).text, "one;\r\nthree;\r\nfour;\n");
is("the patch of a Windows file", change("1\r\n2\r\n3\r\n", (d) => d.replace(2, "two")).patch(), "--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n 1\r\n-2\r\n+two\r\n 3\r\n");
is("the patch that changes only line ends", patch("a", "1\r\n2\r\n", "1\n2\r\n"), "--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-1\r\n+1\n 2\r\n");

const dir = await mkdtemp(join(tmpdir(), "editor-check-"));
try {
  const path = join(dir, "a.txt");
  await writeFile(path, windows);
  const doc = await Document.open(path);
  doc.replace(1, "let a = 9;");
  await doc.save();
  is("a saved Windows file", await readFile(path, "utf8"), windows.replace("a = 1", "a = 9"));
} finally {
  await rm(dir, { recursive: true, force: true });
}
