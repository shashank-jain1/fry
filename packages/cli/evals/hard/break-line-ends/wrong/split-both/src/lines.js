/** The lines of a text. A line end at the very end does not begin another line. */
export function splitLines(text) {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The opposite of `splitLines`: `ended` says whether the last line has a line end. */
export function joinLines(lines, ended = true) {
  return lines.length === 0 ? "" : lines.join("\n") + (ended ? "\n" : "");
}
