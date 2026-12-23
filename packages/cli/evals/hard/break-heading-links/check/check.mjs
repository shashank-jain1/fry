import { fileURLToPath } from "node:url";
import { renderPage } from "../src/page.js";
import { searchIndex } from "../src/search-index.js";
import { addressOf, checkAddresses, checkLinks, loadPages } from "../src/site.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const strip = (html) => html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const headingsOf = (html) => [...html.matchAll(/<h([1-6])[^>]*\bid="([^"]*)"[^>]*>(.*?)<\/h\1>/g)].map((m) => ({ level: Number(m[1]), id: m[2], text: strip(m[3]) }));
const contentsOf = (html) => [...(/<nav>.*?<\/nav>/s.exec(html)?.[0] ?? "").matchAll(/<a href="#([^"]*)">(.*?)<\/a>/g)].map((m) => ({ id: m[1], text: strip(m[2]) }));

/** The rules of docs/links.md for one page. `plainIds` are the ids that worked before, by the place of their heading. */
function check(name, markdown, plainIds) {
  const page = { file: `${name}.md`, title: name, markdown };
  const html = renderPage(page);
  const headings = headingsOf(html);
  const ids = headings.map((h) => h.id);
  if (headings.length !== plainIds.length) fail(`${name}: the page has ${headings.length} headings with an id, not ${plainIds.length}`);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) fail(`${name}: the id "${twice}" is there twice (${ids.join(", ")})`);
  if (ids.some((id) => !id || /\s/.test(id))) fail(`${name}: "${ids.find((id) => !id || /\s/.test(id))}" is no id`);
  plainIds.forEach((want, i) => {
    if (want !== null && ids[i] !== want) fail(`${name}: #${want} led to heading ${i + 1}, "${headings[i].text}", which now has the id "${ids[i]}"`);
  });
  const listed = headings.filter((h) => h.level === 2 || h.level === 3);
  const contents = contentsOf(html);
  if (listed.length >= 2 && JSON.stringify(contents) !== JSON.stringify(listed.map(({ id, text }) => ({ id, text })))) {
    const i = listed.findIndex((h, k) => contents[k]?.id !== h.id);
    fail(`${name}: in the contents, "${listed[i]?.text}" leads to #${contents[i]?.id}, but its id is "${listed[i]?.id}"`);
  }
  const index = searchIndex([page]);
  headings.forEach((h, i) => {
    if (index[i]?.url !== `${addressOf(page)}#${h.id}`) fail(`${name}: the search leads to ${index[i]?.url} for heading ${i + 1}, whose id is "${h.id}"`);
  });
  const links = ids.map((id) => `[x](#${id})`).join(" ");
  const broken = checkLinks([page, { file: "other.md", title: "Other", markdown: `# Other\n\n${ids.map((id) => `[x](${addressOf(page)}#${id})`).join(" ")}` }]);
  if (broken.length > 0) fail(`${name}: a link to a heading that is there is reported: ${broken[0]}`);
  const nowhere = checkLinks([{ ...page, markdown: `${markdown}\n\n${links} [y](#not-there-9)` }]);
  if (nowhere.join() !== `${name}.md: #not-there-9`) fail(`${name}: a link to a heading that is not there is reported as "${nowhere.join()}"`);
  // The same again: nothing is remembered from one page, or one time, to the next.
  if (renderPage(page) !== html) fail(`${name}: the page is another one when it is made a second time`);
  return ids;
}

check("Same", "# Notes\n\n## Version 2\n\n### Fixes\n\na\n\n## Version 1\n\n### Fixes\n\nb\n\n### Fixes\n\nc", ["notes", "version-2", "fixes", "version-1", null, null]);
check("Alone", "# A\n\n## B\n\n## C d", ["a", "b", "c-d"]);
check("Deep", "# Fixes\n\n#### Fixes\n\n## Fixes\n\ntext\n\n### Other\n\n##### Fixes", ["fixes", null, null, "other", null]);
check("Alike", "# T\n\n## C++\n\n## C#x\n\n## C\n\n## *C*!", ["t", "c", "c-x", null, null]);
check("Signs", "# T\n\n## ???\n\n## !!!\n\n## Section", ["t", "section", null, null]);
check("Code", "# T\n\n```\n## Fixes\n```\n\n## Fixes\n\n## [Fixes](#t)\n\n- a\n- b", ["t", "fixes", null]);
// A heading that is really called "Fixes 2" keeps its id, whatever comes before it and however ids are numbered.
for (const how of [(n) => `Fixes ${n}`, (n) => `Fixes (${n})`]) {
  const numbers = [0, 1, 2, 3, 4];
  const numbered = numbers.map((n) => `## ${how(n)}`).join("\n\n");
  const ids = numbers.map((n) => `fixes-${n}`);
  check("Numbered", `# T\n\n## Fixes\n\n## Fixes\n\n## Fixes\n\n${numbered}`, ["t", "fixes", null, null, ...ids]);
  check("Numbered first", `# T\n\n${numbered}\n\n## Fixes\n\n## Fixes\n\n${numbered}\n\n## Fixes`, ["t", ...ids, "fixes", null, null, null, null, null, null, null]);
}

// Addresses of pages.
const pages = await loadPages(fileURLToPath(new URL("../pages", import.meta.url)));
for (let i = 0; i < 2; i++) {
  if (pages.map(addressOf).join() !== "/handbook/house-rules,/handbook/release-notes") fail(`the addresses of the pages are now ${pages.map(addressOf).join(", ")}`);
}
let refused = false;
try {
  checkAddresses([{ file: "a.md", title: "Fixes" }, { file: "b.md", title: "Fixes!" }]);
} catch {
  refused = true;
}
if (!refused) fail("two pages with the same title are not refused");
if (checkLinks(pages).length > 0) fail(`a link in our own pages is broken: ${checkLinks(pages)[0]}`);
const notes = pages.find((p) => p.file === "release-notes.md");
check(notes.title, notes.markdown.replace(/\[the rules\]\([^)]*\)/, "the rules"), ["release-notes", "version-3", "fixes", "version-2", null, "fixes-2"]);
const both = searchIndex(pages).map((s) => s.url);
if (new Set(both).size !== both.length) fail("two sections in the search have the same address");
