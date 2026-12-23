import { parse, plain } from "./markdown.js";
import { addressOf } from "./site.js";
import { counter } from "./slugify.js";

/** What the search knows: for each heading of each page its address and the words under it. */
export function searchIndex(pages) {
  const sections = [];
  for (const page of pages) {
    const idOf = counter();
    let section;
    for (const block of parse(page.markdown)) {
      if (block.type === "heading") {
        const title = plain(block.text);
        section = { title, page: page.title, url: `${addressOf(page)}#${idOf(title)}`, text: "" };
        sections.push(section);
      } else if (section) {
        section.text = [section.text, ...(block.items ?? [block.text]).map(plain)].filter(Boolean).join(" ");
      }
    }
  }
  return sections;
}

/** The sections that hold every word of the query, those with all of them in the title first. */
export function search(index, query) {
  const fold = (s) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const words = fold(query).split(/\s+/).filter(Boolean);
  const has = (text) => words.every((w) => fold(text).includes(w));
  const hits = index.filter((s) => has(`${s.title} ${s.text}`));
  return [...hits.filter((s) => has(s.title)), ...hits.filter((s) => !has(s.title))];
}
