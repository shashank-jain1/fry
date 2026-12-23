import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderPage } from "../src/page.js";
import { search, searchIndex } from "../src/search-index.js";
import { addressOf, checkAddresses, checkLinks, loadPages } from "../src/site.js";
import { slugify } from "../src/slugify.js";

const pages = await loadPages(fileURLToPath(new URL("../pages", import.meta.url)));

test("texts as parts of an address", () => {
  assert.equal(slugify("Où est-ce?"), "ou-est-ce");
  assert.equal(slugify("Straße & Weg"), "strasse-weg");
  assert.equal(slugify("???"), "section");
});

test("pages have their address from their title", () => {
  assert.deepEqual(pages.map(addressOf), ["/handbook/house-rules", "/handbook/release-notes"]);
  assert.throws(() => checkAddresses([{ file: "a.md", title: "A b" }, { file: "b.md", title: "a, B" }]), /a\.md/);
});

test("a page has ids on its headings, and contents", () => {
  const html = renderPage(pages[0]);
  assert.match(html, /<h1 id="house-rules">House rules<\/h1>\n<nav><ul><li class="level-2"><a href="#who-decides">Who decides<\/a>/);
  assert.match(html, /<h2 id="who-decides-when-nobody-does">/);
});

test("the search leads to a heading", () => {
  const [first] = search(searchIndex(pages), "whoever work");
  assert.equal(first.url, "/handbook/house-rules#who-decides");
});

test("links are checked", () => {
  assert.deepEqual(checkLinks(pages), []);
  assert.deepEqual(checkLinks([{ file: "x.md", title: "X", markdown: "# X\n\n[a](#y) [b](/handbook/z) [c](https://example.com#q) [d](#x)" }]), ["x.md: #y", "x.md: /handbook/z"]);
});
