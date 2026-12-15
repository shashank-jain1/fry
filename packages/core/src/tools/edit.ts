import { readFile, stat, writeFile } from "node:fs/promises";
import { compactDiff, diffLines } from "./diff.js";
import { displayPath, looksBinary, resolvePath } from "./files.js";
import { type Tool, ToolError } from "./types.js";
import { renderPreview } from "./write.js";

interface Args {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

/** Lines of the edited region shown back to the model. */
const SHOW_LINES = 12;
const SHOW_LINE_CHARS = 500;

export const editTool: Tool<Args> = {
  name: "edit",
  kind: "write",
  description:
    "Replace text in a file you have read. old_string must match the file exactly once (include surrounding lines to make it unique), or set replace_all. Whitespace and quote-style differences are tolerated as a fallback.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path" },
      old_string: { type: "string", description: "Exact text to replace" },
      new_string: { type: "string", description: "Replacement text" },
      replace_all: { type: "boolean", description: "Replace every match" },
    },
    required: ["path", "old_string", "new_string"],
  },
  describe(args, state) {
    const path = resolvePath(state.root, args.path);
    const shown = displayPath(state.root, path);
    return { subject: shown, paths: [path], title: `Edit ${shown}` };
  },
  async preview(args, state) {
    try {
      const path = resolvePath(state.root, args.path);
      const file = normalise(await readFile(path, "utf8"), args);
      const result = applyEdit(file.content, file.oldStr, file.newStr, args.replace_all ?? false, "");
      return renderPreview(diffLines(file.content, result.text));
    } catch {
      return undefined;
    }
  },
  async execute(args, ctx) {
    const { state } = ctx;
    const path = resolvePath(state.root, args.path);
    const shown = displayPath(state.root, path);
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new ToolError(`${shown} does not exist. Use write to create it.`);
    if (info.isDirectory()) throw new ToolError(`${shown} is a folder, not a file.`);
    state.files.assertFresh(path, shown);

    const buffer = await readFile(path);
    if (looksBinary(buffer)) throw new ToolError(`${shown} is a binary file and cannot be edited.`);
    const file = normalise(buffer.toString("utf8"), args);
    const result = applyEdit(file.content, file.oldStr, file.newStr, args.replace_all ?? false, shown);
    await writeFile(path, file.crlf ? result.text.replaceAll("\n", "\r\n") : result.text);
    state.files.mark(path);

    const diff = diffLines(file.content, result.text);
    const n = result.replacements;
    let content = `Edited ${shown}: ${n} replacement${n === 1 ? "" : "s"} (+${diff.added} −${diff.removed}).`;
    if (result.fuzzy) content += " Matched after ignoring whitespace and quote differences.";
    content += `\n\n${excerpt(result.text, result.firstStart, result.firstEnd)}`;
    return { content, details: { path: shown, replacements: n, diff: compactDiff(diff) } };
  },
};

/**
 * Work on LF text when the file consistently uses CRLF, so a model that writes "\n" still
 * matches. The file is written back with CRLF.
 */
function normalise(raw: string, args: Args): { content: string; oldStr: string; newStr: string; crlf: boolean } {
  const crlf = raw.includes("\r\n") && !/(^|[^\r])\n/.test(raw);
  if (!crlf) return { content: raw, oldStr: args.old_string, newStr: args.new_string, crlf };
  return {
    content: raw.replaceAll("\r\n", "\n"),
    oldStr: args.old_string.replaceAll("\r\n", "\n"),
    newStr: args.new_string.replaceAll("\r\n", "\n"),
    crlf,
  };
}

interface Span {
  start: number;
  end: number;
  text: string;
}

export interface EditResult {
  text: string;
  replacements: number;
  /** True when the match needed the whitespace/quote fallback. */
  fuzzy: boolean;
  /** Where the first replacement sits in the new text. */
  firstStart: number;
  firstEnd: number;
}

/** Apply one edit to `content`, or throw a ToolError the model can act on. */
export function applyEdit(content: string, oldStr: string, newStr: string, replaceAll: boolean, shown: string): EditResult {
  if (oldStr === "") throw new ToolError("old_string is empty. Give the exact text to replace, or use write to create a file.");
  if (oldStr === newStr) throw new ToolError("old_string and new_string are the same; there is nothing to change.");

  let spans = exactSpans(content, oldStr, newStr);
  let fuzzy = false;
  if (spans.length === 0) {
    // Curly quotes map one-to-one onto straight ones, so offsets found here are valid in the original.
    spans = exactSpans(straightQuotes(content), straightQuotes(oldStr), newStr);
    if (spans.length === 0) spans = lineSpans(content, oldStr, newStr);
    fuzzy = spans.length > 0;
  }
  const where = shown ? ` in ${shown}` : "";
  if (spans.length === 0) throw new ToolError(missMessage(content, oldStr, where));
  if (spans.length > 1 && !replaceAll) {
    const lines = spans.map((s) => lineAt(content, s.start));
    throw new ToolError(
      `old_string matches ${spans.length} places${where} (lines ${lines.join(", ")}). Include more surrounding lines to make it unique, or set replace_all.`,
    );
  }

  let text = "";
  let pos = 0;
  let firstStart = 0;
  let firstEnd = 0;
  spans.forEach((span, k) => {
    text += content.slice(pos, span.start);
    if (k === 0) firstStart = text.length;
    text += span.text;
    if (k === 0) firstEnd = text.length;
    pos = span.end;
  });
  text += content.slice(pos);
  return { text, replacements: spans.length, fuzzy, firstStart, firstEnd };
}

function exactSpans(haystack: string, needle: string, text: string): Span[] {
  const spans: Span[] = [];
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    spans.push({ start: at, end: at + needle.length, text });
    at = haystack.indexOf(needle, at + needle.length);
  }
  return spans;
}

/**
 * Match whole lines, ignoring leading and trailing whitespace and quote style. When the
 * file is indented differently from old_string, new_string is shifted by the same amount.
 */
function lineSpans(content: string, oldStr: string, newStr: string): Span[] {
  const fileLines = content.split("\n");
  const oldLines = oldStr.split("\n");
  const trailingNewline = oldLines.length > 1 && oldLines.at(-1) === "";
  if (trailingNewline) oldLines.pop();
  const want = oldLines.map(norm);
  const anchor = want.findIndex((line) => line !== "");
  if (anchor === -1) return [];

  const starts: number[] = [];
  let offset = 0;
  for (const line of fileLines) {
    starts.push(offset);
    offset += line.length + 1;
  }

  const spans: Span[] = [];
  for (let i = 0; i + want.length <= fileLines.length; i++) {
    if (!want.every((w, k) => norm(fileLines[i + k]!) === w)) continue;
    const last = i + want.length - 1;
    let start = starts[i]!;
    let end = starts[last]! + fileLines[last]!.length;
    let text = reindent(newStr, indentOf(oldLines[anchor]!), indentOf(fileLines[i + anchor]!));
    if (trailingNewline && text.endsWith("\n")) text = text.slice(0, -1);
    if (text === "") {
      // Deleting whole lines: take one line break with them.
      if (last + 1 < fileLines.length) end = starts[last + 1]!;
      else if (start > 0) start--;
    }
    spans.push({ start, end, text });
    i = last;
  }
  return spans;
}

const QUOTES: Record<string, string> = { "‘": "'", "’": "'", "‚": "'", "‛": "'", "“": '"', "”": '"', "„": '"', "‟": '"' };

function straightQuotes(s: string): string {
  return s.replace(/[‘’‚‛“”„‟]/g, (q) => QUOTES[q] ?? q);
}

function norm(line: string): string {
  return straightQuotes(line.trim());
}

function indentOf(line: string): string {
  return /^[ \t]*/.exec(line)![0];
}

function reindent(text: string, from: string, to: string): string {
  if (from === to) return text;
  return text
    .split("\n")
    .map((line) => {
      if (line.trim() === "") return line;
      if (line.startsWith(from)) return to + line.slice(from.length);
      // Less indented than old_string's first line: shift by the difference where possible.
      if (to.length > from.length) return to.slice(0, to.length - from.length) + line;
      return line.slice(Math.min(indentOf(line).length, from.length - to.length));
    })
    .join("\n");
}

function lineAt(text: string, offset: number): number {
  let n = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function numbered(lines: string[], first: number, last: number): string {
  const out: string[] = [];
  for (let n = first; n <= last; n++) {
    let line = lines[n - 1] ?? "";
    if (line.length > SHOW_LINE_CHARS) line = `${line.slice(0, SHOW_LINE_CHARS)}…`;
    out.push(`${n}\t${line}`);
  }
  return out.join("\n");
}

/** The edited region with a line of context each side, numbered like read. */
function excerpt(text: string, start: number, end: number): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "" && lines.length > 1) lines.pop();
  const total = lines.length;
  const firstLine = lineAt(text, start);
  const lastLine = end > start ? lineAt(text, end - 1) : firstLine;
  const from = Math.max(1, firstLine - 1);
  const to = Math.min(total, lastLine + 1);
  if (to - from + 1 <= SHOW_LINES) return numbered(lines, from, to);
  return `${numbered(lines, from, from + SHOW_LINES - 1)}\n… (${to - from + 1 - SHOW_LINES} more edited lines)`;
}

/** A miss: point at the file line most like old_string's first non-blank line. */
function missMessage(content: string, oldStr: string, where: string): string {
  const message = `old_string was not found${where}.`;
  const target = oldStr.split("\n").map(norm).find((line) => line !== "");
  const lines = content.split("\n");
  let best = -1;
  let bestScore = 0;
  if (target) {
    const wanted = bigrams(target.slice(0, SHOW_LINE_CHARS));
    let size = 0;
    for (const count of wanted.values()) size += count;
    lines.forEach((line, i) => {
      const score = similarity(wanted, size, norm(line).slice(0, SHOW_LINE_CHARS));
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    });
  }
  if (best === -1 || bestScore < 0.3) return `${message} No similar lines found; read the file again to get the exact text.`;
  const n = best + 1;
  const from = Math.max(1, n - 2);
  const to = Math.min(lines.length, n + 2);
  return `${message} The closest line is ${n}:\n${numbered(lines, from, to)}\nCopy the exact text from the file, or read it again.`;
}

function bigrams(s: string): Map<string, number> {
  const grams = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  return grams;
}

/** Dice coefficient over character pairs: 1 for identical, 0 for nothing in common. */
function similarity(wanted: Map<string, number>, size: number, line: string): number {
  if (size === 0 || line.length < 2) return 0;
  const left = new Map(wanted);
  let hits = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const g = line.slice(i, i + 2);
    const count = left.get(g) ?? 0;
    if (count > 0) {
      left.set(g, count - 1);
      hits++;
    }
  }
  return (2 * hits) / (size + line.length - 1);
}
