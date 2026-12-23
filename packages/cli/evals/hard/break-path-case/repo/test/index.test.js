import assert from "node:assert/strict";
import { test } from "node:test";
import { FileIndex } from "../src/file-index.js";
import { normalizePath } from "../src/paths.js";
import { fromJson, toJson } from "../src/saved.js";
import { fileList, search } from "../src/search.js";
import { applyEvents } from "../src/watcher.js";

const linux = { root: "/work/shop", platform: "linux", ignore: ["build/", "*.log"] };
const windows = { root: "c:\\work\\shop", platform: "win32", ignore: ["build/", "*.log"] };

test("paths", () => {
  assert.equal(normalizePath("c:\\work\\.\\shop\\", "win32"), "c:/work/shop");
  assert.equal(normalizePath("/a/b/../c\\d", "linux"), "/a/c\\d");
});

test("files of the workspace are found by their words", () => {
  const index = new FileIndex(linux);
  assert.equal(index.update("/work/shop/src/cart.js", "export let total = 1;", 1), true);
  assert.equal(index.update("/work/shop/README.md", "The cart has a total.", 1), true);
  assert.equal(index.update("/work/shop/build/cart.js", "total", 1), false);
  assert.equal(index.update("/work/shopping/cart.js", "total", 1), false);
  assert.deepEqual(search(index, "tot").map((h) => h.path), ["/work/shop/README.md", "/work/shop/src/cart.js"]);
  assert.deepEqual(search(index, "total cart").map((h) => h.path), ["/work/shop/README.md"]);
  assert.deepEqual(fileList(index), [{ folder: "", files: ["README.md"] }, { folder: "src", files: ["cart.js"] }]);
});

test("old news is left out", () => {
  const index = new FileIndex(windows);
  index.update("c:\\work\\shop\\cart.js", "new", 5);
  assert.equal(index.update("c:/work/shop/cart.js", "old", 4), false);
  assert.equal(search(index, "new").length, 1);
});

test("folders are removed and renamed with what is in them", () => {
  const index = new FileIndex(windows);
  for (const f of ["src/a.js", "src/b.js", "src2/c.js"]) index.update(`c:/work/shop/${f}`, "x", 1);
  index.rename("c:\\work\\shop\\src2", "c:\\work\\shop\\lib");
  assert.equal(index.remove("c:\\work\\shop\\src"), 2);
  assert.deepEqual(index.paths, ["c:/work/shop/lib/c.js"]);
});

test("what the watcher saw", () => {
  const index = new FileIndex(linux);
  const read = [];
  const events = [
    { type: "change", path: "/work/shop/a.js", changed: 1 },
    { type: "change", path: "/work/shop/a.js", changed: 2 },
    { type: "rename", path: "/work/shop/a.js", to: "/work/shop/b.js" },
  ];
  applyEvents(index, events, (path) => (read.push(path), "one"));
  assert.deepEqual(read, ["/work/shop/a.js"]);
  assert.deepEqual(index.paths, ["/work/shop/b.js"]);
});

test("the index is saved and read again", () => {
  const index = new FileIndex(windows);
  index.update("c:\\work\\shop\\cart.js", "cart total", 7);
  assert.deepEqual(JSON.parse(toJson(index)), { version: 1, files: { "c:/work/shop/cart.js": { changed: 7, words: ["cart", "total"] } } });
  assert.deepEqual(fromJson(toJson(index), windows).paths, ["c:/work/shop/cart.js"]);
});
