import { shownLines, splitLines } from "./lines.js";
import { visible } from "./viewer.js";

/**
 * Every match of `pattern` (the source of a regular expression, matched line by line) in `text`:
 * the line and column (from 1), the offset in the text (from 0) and what was matched.
 */
export function find(text, pattern, { ignoreCase = false } = {}) {
  const re = new RegExp(pattern, ignoreCase ? "giu" : "gu");
  const found = [];
  let start = 0;
  const shown = shownLines(text);
  splitLines(text).forEach((line, i) => {
    for (const m of shown[i].matchAll(re)) {
      if (m[0] === "") continue;
      found.push({ line: i + 1, column: m.index + 1, offset: start + m.index, match: m[0] });
    }
    start += line.length + 1;
  });
  return found;
}

/** The list of results for several files: one line for each line with a match, `name:line: text`. */
export function resultList(files, pattern, options) {
  const out = [];
  for (const { name, text } of files) {
    const lines = shownLines(text);
    const hits = new Set(find(text, pattern, options).map((f) => f.line));
    for (const n of hits) out.push(`${name}:${n}: ${visible(lines[n - 1]).trimStart()}`);
  }
  return out;
}
