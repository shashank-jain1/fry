const colour = /\x1b\[[0-9;]*m/g;
const none = /^\p{Mark}$/u;
const wide = /^[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]$/u;

/** How many columns a text takes in the terminal. */
export function displayWidth(text) {
  let width = 0;
  for (const c of text.replace(colour, "")) width += none.test(c) ? 0 : wide.test(c) ? 2 : 1;
  return width;
}

/** The text, cut to `max` columns with … at the end when it takes more. */
export function truncate(text, max) {
  if (displayWidth(text) <= max) return text;
  let result = "";
  let width = 0;
  for (const part of text.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) {
      result += part;
      continue;
    }
    for (const c of part) {
      width += displayWidth(c);
      if (width > max - 1) return `${result}…${result.includes("\x1b[") ? "\x1b[0m" : ""}`;
      result += c;
    }
  }
  return result;
}
