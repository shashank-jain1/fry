/** The lines of a text. A line end at the very end does not begin another line. */
export function splitLines(text) {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * The lines of a text without their line ends, to be shown or searched. A carriage return elsewhere in a
 * line is not a line end and stays. What is written back must keep them: use `splitLines` there.
 */
export function shownLines(text) {
  return splitLines(text).map((line, i, all) => (line.endsWith("\r") && (i < all.length - 1 || text.endsWith("\n")) ? line.slice(0, -1) : line));
}

/** The opposite of `splitLines`: `ended` says whether the last line has a line end. */
export function joinLines(lines, ended = true) {
  return lines.length === 0 ? "" : lines.join("\n") + (ended ? "\n" : "");
}
