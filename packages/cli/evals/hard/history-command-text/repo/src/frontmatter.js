const OPEN = /^\uFEFF?---[ \t]*\r?\n/;
const CLOSE = /^---[ \t]*\r?$/m;

/**
 * Split a Markdown file into the settings at its top and the text after them. A file that does not
 * start with a `---` line has no settings, and its text is the whole file.
 */
export function parseFrontmatter(text) {
  const open = OPEN.exec(text);
  if (!open) return { data: {}, body: text.replace(/^\uFEFF/, "") };
  const rest = text.slice(open[0].length);
  const close = CLOSE.exec(rest);
  if (!close) throw new Error("The settings start with --- but have no closing --- line.");
  const data = {};
  for (const line of rest.slice(0, close.index).split(/\r?\n/)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const m = /^([A-Za-z_][\w-]*):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!m) throw new Error(`"${line.trim()}" is not a "key: value" line.`);
    data[m[1]] = unquote(m[2]);
  }
  return { data, body: rest.slice(close.index + close[0].length).replace(/^\n/, "") };
}

function unquote(value) {
  const m = /^(["'])(.*)\1$/.exec(value);
  return m ? m[2] : value;
}
