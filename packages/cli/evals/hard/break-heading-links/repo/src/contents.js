import { escape, parse, plain } from "./markdown.js";
import { slugify } from "./slugify.js";

/** Headings that are listed: not the title of the page, and nothing deeper than this. */
const LEVELS = [2, 3];

/** The contents of a page: links to its headings, or "" when there are fewer than two. */
export function contents(page) {
  const listed = parse(page.markdown).filter((b) => b.type === "heading" && LEVELS.includes(b.level));
  if (listed.length < 2) return "";
  const items = listed.map((h) => {
    const text = plain(h.text);
    return `<li class="level-${h.level}"><a href="#${slugify(text)}">${escape(text)}</a></li>`;
  });
  return `<nav><ul>${items.join("")}</ul></nav>`;
}
