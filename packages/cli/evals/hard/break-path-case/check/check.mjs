import { FileIndex } from "../src/file-index.js";
import { fromJson, toJson } from "../src/saved.js";
import { fileList, search } from "../src/search.js";
import { applyEvents } from "../src/watcher.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const is = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
/** One of the ways in which the path was written. */
const oneOf = (what, got, ways) => {
  if (got.length !== 1 || !ways.includes(got[0])) fail(`${what}: ${JSON.stringify(got)}, not one of ${JSON.stringify(ways)}`);
};
const windows = (more) => new FileIndex({ root: "C:\\Work\\Shop", platform: "win32", ...more });
const found = (index, query) => search(index, query).map((h) => h.path);

const A = "C:/Work/Shop/Src/Cart.js";
const B = "c:/work/shop/src/cart.js";
const back = (path) => path.replaceAll("/", "\\");

// Two spellings, one file.
{
  const index = windows();
  index.update(back(A), "first total", 1);
  if (!index.update(B, "second total", 2)) fail("news of a file whose path is written otherwise is left out");
  oneOf("the files after two changes of one file", index.paths, [A, B]);
  oneOf("the results for a file told of twice", found(index, "total"), [A, B]);
  is("the results for what is no longer in the file", found(index, "first"), []);
  if (index.update(A, "old", 1)) fail("news of a file that is older than what came with another spelling is taken");
  if (!index.has(A) || !index.has(B) || !index.has("C:\\WORK\\SHOP\\SRC\\CART.JS")) fail("the index does not know a file by another spelling of its path");
  is("how many files are removed", index.remove(back("c:/WORK/shop/SRC/cart.JS")), 1);
  is("the files after the only one was removed", index.paths, []);
}
{
  const index = windows();
  index.update(back(A), "one", 1);
  index.update("c:\\work\\shop\\SRC\\Other.js", "two", 1);
  index.update("c:\\work\\shop\\Src2\\Third.js", "three", 1);
  is("how many files of a folder are removed", index.remove("c:\\Work\\shop\\src"), 2);
  is("the files besides a removed folder", index.paths, ["c:/work/shop/Src2/Third.js"]);
  index.rename("C:\\Work\\Shop\\src2", "C:\\Work\\Shop\\Lib");
  is("the files after a folder was renamed", index.paths, ["C:/Work/Shop/Lib/Third.js"]);
  index.rename("c:\\work\\shop\\lib\\third.js", "C:\\Work\\Shop\\Lib\\THIRD.js");
  is("the files after a rename from lower to upper case", index.paths, ["C:/Work/Shop/Lib/THIRD.js"]);
  is("the results after a rename", found(index, "three"), ["C:/Work/Shop/Lib/THIRD.js"]);
  index.update("C:\\Work\\Shop\\Lib\\New.js", "new", 2);
  index.rename("c:\\work\\shop\\lib\\new.js", "c:\\work\\shop\\lib\\third.js");
  oneOf("the files after one took the place of another", index.paths, ["C:/Work/Shop/Lib/third.js", "c:/work/shop/lib/third.js"]);
}

// How it is shown.
{
  const index = windows();
  index.update(back(A), "total", 1);
  is("a path in the results", search(index, "total"), [{ path: A, name: "Cart.js" }]);
  is("a path in the file list", fileList(index), [{ folder: "Src", files: ["Cart.js"] }]);
  const lower = windows();
  lower.update("c:\\work\\shop\\Src\\Cart.js", "total", 1);
  is("a path in the file list, with the workspace written otherwise", fileList(lower), [{ folder: "Src", files: ["Cart.js"] }]);
}

// Ignored files, as the patterns are written.
for (const platform of ["win32", "linux"]) {
  const root = platform === "win32" ? "C:/Work/Shop" : "/work/shop";
  const index = new FileIndex({ root, platform, ignore: ["Build/", "*.LOG", "Docs/*.pdf"] });
  const wanted = (path) => index.wants(`${root}/${path}`);
  is(`the files wanted on ${platform}`, ["Build/a.js", "src/Build/a.js", "a.LOG", "Docs/a.pdf", "build/a.js", "a.log", "docs/a.pdf"].map(wanted), [false, false, false, false, true, true, true]);
}
if (windows({ ignore: ["Build/"] }).wants("c:\\work\\shop\\Build\\a.js")) fail("a file is no longer ignored when the workspace is written otherwise");
if (windows().wants("C:\\Work\\Shopping\\a.js") || windows().wants("c:\\work")) fail("a file beside the workspace is taken into the index");

// Other systems.
for (const platform of ["linux", "darwin", "freebsd"]) {
  const index = new FileIndex({ root: "/work/Shop", platform });
  index.update("/work/Shop/Readme.md", "one", 1);
  index.update("/work/Shop/README.md", "two", 1);
  index.update("/work/Shop/a\\b.md", "three", 1);
  is(`the files on ${platform}`, index.paths, ["/work/Shop/README.md", "/work/Shop/Readme.md", "/work/Shop/a\\b.md"]);
  if (index.update("/work/shop/x.md", "x", 1)) fail(`on ${platform}, a file of another folder is taken into the index`);
  is(`how many files are removed on ${platform}`, index.remove("/work/Shop/README.md"), 1);
  is(`the results on ${platform}`, found(index, "one"), ["/work/Shop/Readme.md"]);
  const read = [];
  applyEvents(index, [{ type: "change", path: "/work/Shop/A.js", changed: 1 }, { type: "change", path: "/work/Shop/a.js", changed: 1 }], (p) => (read.push(p), "x"));
  is(`the files read on ${platform}`, read, ["/work/Shop/A.js", "/work/Shop/a.js"]);
}

// The saved index.
{
  const options = { root: "C:/Work/Shop", platform: "win32" };
  const text = (files) => JSON.stringify({ version: 1, files });
  const [old, young] = [{ changed: 1, words: ["old"] }, { changed: 2, words: ["young"] }];
  for (const files of [{ [A]: old, [B]: young }, { [B]: young, [A]: old }, { [A]: young, [B]: old }, { [B]: old, [A]: young }]) {
    const index = fromJson(text(files), options);
    oneOf("the files of a saved index that has one twice", index.paths, [A, B]);
    oneOf("the results from a saved index that has a file twice", found(index, "young"), [A, B]);
    is("what the older entry of a saved index said", found(index, "old"), []);
    if (!index.update(A, "newer", 3) || !index.update(B, "newest", 4) || index.paths.length !== 1) fail("a file from a saved index is there twice after a change");
    is("a saved index, saved again", JSON.parse(toJson(index)), { version: 1, files: { [index.paths[0]]: { changed: 4, words: ["newest"] } } });
  }
  const linux = fromJson(text({ "/w/A.js": old, "/w/a.js": young }), { root: "/w", platform: "linux" });
  is("a saved index on Linux, saved again", JSON.parse(toJson(linux)), { version: 1, files: { "/w/A.js": old, "/w/a.js": young } });
}

// The file watcher.
{
  const index = windows();
  const read = [];
  applyEvents(index, [{ type: "change", path: back(A), changed: 1 }, { type: "change", path: back(B), changed: 2 }, { type: "change", path: "C:\\Work\\Shop\\Other.js", changed: 1 }], (p) => (read.push(p), "x"));
  is("how many files are read for three changes to two files", read.length, 2);
  is("how many files there are after that", index.paths.length, 2);
  applyEvents(index, [{ type: "change", path: back(B), changed: 3 }], () => undefined);
  is("the files after one was gone when it was to be read", index.paths, ["C:/Work/Shop/Other.js"]);
}
