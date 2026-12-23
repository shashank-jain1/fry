import { splitLines } from "./lines.js";

const CONTEXT = 3;

/**
 * The difference between two versions of a file in the form `git apply` takes, as one piece from
 * the first line that differs to the last. "" when they are the same.
 */
export function patch(name, before, after) {
  if (before === after) return "";
  const [a, b] = [marked(before), marked(after)];
  let from = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) from++;
  let [endA, endB] = [a.length, b.length];
  while (endA > from && endB > from && a[endA - 1] === b[endB - 1]) [endA, endB] = [endA - 1, endB - 1];

  const first = Math.max(0, from - CONTEXT);
  const after3 = a.slice(endA, endA + CONTEXT);
  const lines = [
    ...a.slice(first, from).map((l) => ` ${l}`),
    ...a.slice(from, endA).map((l) => `-${l}`),
    ...b.slice(from, endB).map((l) => `+${l}`),
    ...after3.map((l) => ` ${l}`),
  ];
  const range = (count) => `${count === 0 ? first : first + 1},${count}`;
  const [old, now] = [endA + after3.length - first, endB + after3.length - first];
  return [`--- a/${name}`, `+++ b/${name}`, `@@ -${range(old)} +${range(now)} @@`, ...lines, ""].join("\n");
}

/** The lines, the last one with git's remark when it has no line end. */
function marked(text) {
  const lines = splitLines(text);
  if (lines.length > 0 && !text.endsWith("\n")) lines.push(`${lines.pop()}\n\\ No newline at end of file`);
  return lines;
}
