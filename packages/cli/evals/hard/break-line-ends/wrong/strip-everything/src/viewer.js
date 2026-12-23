import { splitLines } from "./lines.js";

const TAB = 4;

/** Signs that cannot be seen: a tab becomes spaces up to the next stop, others are shown as "^" and a letter. */
export function visible(line) {
  let out = "";
  for (const c of line) {
    const code = c.codePointAt(0);
    if (c === "\r") continue;
    if (c === "\t") out += " ".repeat(TAB - (out.length % TAB));
    else if (code < 32) out += `^${String.fromCharCode(code + 64)}`;
    else if (code === 127) out += "^?";
    else out += c;
  }
  return out;
}

/** One page of a text: `height` lines from line `top` (counted from 1), each with its number, cut at `width`. */
export function page(text, { top = 1, height = 24, width = 80 } = {}) {
  const lines = splitLines(text);
  const digits = String(lines.length).length;
  return lines.slice(top - 1, top - 1 + height).map((line, i) => {
    const number = String(top + i).padStart(digits);
    const shown = visible(line);
    const room = width - digits - 2;
    return `${number}  ${shown.length > room ? `${shown.slice(0, room - 1)}…` : shown}`;
  });
}
