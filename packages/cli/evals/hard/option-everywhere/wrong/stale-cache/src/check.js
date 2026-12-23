import { readFileSync } from "node:fs";
import { basename } from "node:path";

/** `{ file, problems: [{ line, message }] }`, and `skipped: "why"` for a file that was not checked. */
export function checkFile(path, options, cache) {
  const bytes = readFileSync(path);
  const known = cache?.find(path, bytes, options);
  if (known) return known;
  const result = inspect(path, bytes, options);
  cache?.keep(path, bytes, options, result);
  return result;
}

function inspect(path, bytes, options) {
  if (bytes.includes(0)) return { file: basename(path), skipped: "binary", problems: [] };
  if (bytes.length > options.maxFileSize) return { file: basename(path), skipped: "too large", problems: [] };
  const problems = [];
  bytes.toString("utf8").split(/\r?\n/).forEach((text, i) => {
    const line = i + 1;
    if (text.length > options.maxLineLength) problems.push({ line, message: `${text.length} characters, ${options.maxLineLength} allowed` });
    if (options.tabs === "error" && text.includes("\t")) problems.push({ line, message: "tab" });
    if (/[ \t]$/.test(text)) problems.push({ line, message: "trailing space" });
  });
  return { file: basename(path), problems };
}
