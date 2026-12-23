import { splitLines } from "./lines.js";

/** What the status line says about a text: "12 lines, 340 characters, longest 48". */
export function stats(text) {
  const lines = splitLines(text);
  const ends = text === "" || text.endsWith("\n") ? lines.length : lines.length - 1;
  const characters = lines.reduce((n, l) => n + l.length, 0) + ends;
  const longest = lines.reduce((n, l) => Math.max(n, l.length), 0);
  return `${lines.length} line${lines.length === 1 ? "" : "s"}, ${characters} characters, longest ${longest}`;
}
