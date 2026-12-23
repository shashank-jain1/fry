import { readFile, stat, writeFile } from "node:fs/promises";
import { compactDiff, diffLines } from "./diff.js";
import { displayPath, looksBinary, resolvePath } from "./files.js";
import { type Tool, ToolError, type ToolSessionState } from "./types.js";
import { renderPreview } from "./write.js";

interface Change {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

type Args = Partial<Change> & { changes?: (Omit<Change, "path"> & { path?: string })[] };

/** Lines of the edited region shown back to the model. */
const SHOW_LINES = 12;
/** The same for each of several edits. */
const SHOW_LINES_MANY = 4;
const SHOW_LINE_CHARS = 500;
const MAX_CHANGES = 30;

export const editTool: Tool<Args> = {
  name: "edit",
  kind: "write",
  description:
    "Replace text in files you have read. old_string must match the file exactly once (include surrounding lines to make it unique), or set replace_all. Whitespace and quote-style differences are tolerated as a fallback. For several edits, in one file or many, give changes: they are made together, or none is.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path" },
      old_string: { type: "string", description: "Exact text to replace" },
      new_string: { type: "string", description: "Replacement text" },
      replace_all: { type: "boolean", description: "Replace every match" },
      changes: {
        type: "array",
        description: `Up to ${MAX_CHANGES} edits instead of one, in order`,
        items: {
          type: "object",
          properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } },
          required: ["old_string", "new_string"],
        },
      },
    },
  },
  describe(args, state) {
    const changes = changesOf(args);
    const paths = [...new Set(changes.map((c) => resolvePath(state.root, c.path)))];
    const shown = paths.map((p) => displayPath(state.root, p));
    const title = shown.length === 1 ? `Edit ${shown[0]!}${changes.length > 1 ? ` (${changes.length} places)` : ""}` : `Edit ${shown.length} files: ${shown.join(", ")}`;
    return { subject: shown.join(", "), paths, title };
  },
  async preview(args, state) {
    try {
      const { files } = await plan(changesOf(args), state, false);
      return files.map((f) => `${files.length > 1 ? `--- ${f.shown}\n` : ""}${renderPreview(diffLines(f.before, f.text))}`).join("\n");
    } catch {
      return undefined;
    }
  },
  async execute(args, ctx) {
    const { state } = ctx;
    const changes = changesOf(args);
    const { files, results } = await plan(changes, state, true);
    const written: FilePlan[] = [];
    try {
      for (const f of files) {
        // Listed first: a write that fails half-way leaves a broken file too.
        written.push(f);
        await writeFile(f.path, f.crlf ? f.text.replaceAll("\n", "\r\n") : f.text);
        state.files.mark(f.path);
      }
    } catch (error) {
      for (const f of written) {
        await writeFile(f.path, f.raw).catch(() => {});
        state.files.mark(f.path);
      }
      throw new ToolError(`Could not write ${written.at(-1)!.shown}: ${(error as Error).message}. Nothing was changed.`);
    }

    const done = files.map((f) => ({ path: f.shown, replacements: f.replacements, diff: compactDiff(diffLines(f.before, f.text)) }));
    const fuzzy = results.some((r) => r.fuzzy) ? " Matched after ignoring whitespace and quote differences." : "";
    if (changes.length === 1) {
      const [only] = done;
      const r = results[0]!;
      const n = r.replacements;
      const content = `Edited ${only!.path}: ${n} replacement${n === 1 ? "" : "s"} (+${only!.diff.added} −${only!.diff.removed}).${fuzzy}\n\n${excerpt(files[0]!.text, r.firstStart, r.firstEnd)}`;
      return { content, details: { ...only } };
    }
    const added = done.reduce((n, f) => n + f.diff.added, 0);
    const removed = done.reduce((n, f) => n + f.diff.removed, 0);
    const parts = files.map((f, i) => {
      const spots = results.filter((r) => r.file === f).map((r) => excerpt(f.text, r.firstStart, r.firstEnd, SHOW_LINES_MANY));
      return `${f.shown} (+${done[i]!.diff.added} −${done[i]!.diff.removed})\n${spots.join("\n…\n")}`;
    });
    return {
      content: `Made ${changes.length} edits in ${files.length} file${files.length === 1 ? "" : "s"} (+${added} −${removed}).${fuzzy}\n\n${parts.join("\n\n")}`,
      details: files.length === 1 ? { ...done[0] } : { files: done, diff: { added, removed, hunks: [] } },
    };
  },
};

/** The edits a call asks for. Throws when it is neither one edit nor a list. */
function changesOf(args: Args): Change[] {
  if (args.changes?.length) {
    const all = allChanges(args);
    if (all.length > MAX_CHANGES) throw new ToolError(`At most ${MAX_CHANGES} edits fit in one call; this has ${all.length}.`);
    return all.map((c, i) => {
      const path = c.path ?? args.path;
      if (!path) throw new ToolError(`changes[${i}] has no path.`);
      return { ...c, path };
    });
  }
  for (const key of ["path", "old_string", "new_string"] as const) if (args[key] === undefined) throw new ToolError(`Invalid arguments for edit: missing required field "${key}" (or give changes).`);
  return [args as Change];
}

/**
 * The list, with an edit written beside it as the first one: models fill in both. The same edit in
 * both places is one edit, and empty fields are none.
 */
function allChanges<T extends { path?: unknown; old_string?: unknown; new_string?: unknown; replace_all?: unknown; changes?: unknown }>(args: T): NonNullable<Args["changes"]> {
  const list = args.changes as NonNullable<Args["changes"]>;
  if (typeof args.old_string !== "string" || args.old_string === "" || typeof args.new_string !== "string") return list;
  if (list.some((c) => (c.path ?? args.path) === args.path && c.old_string === args.old_string && c.new_string === args.new_string)) return list;
  return [{ ...(typeof args.path === "string" ? { path: args.path } : {}), old_string: args.old_string, new_string: args.new_string, ...(args.replace_all === true ? { replace_all: true } : {}) }, ...list];
}

/** The files a call to edit or write is about, as the model wrote them. */
export function editedPaths(args: Record<string, unknown>): string[] {
  const list = Array.isArray(args.changes) && args.changes.length > 0 ? allChanges(args).map((c) => (c as { path?: unknown } | null)?.path ?? args.path) : [args.path];
  return [...new Set(list.filter((p): p is string => typeof p === "string" && p !== ""))];
}

/** The files an edit or write changed, from its result's details. */
export function changedPaths(details: Record<string, unknown> | undefined): string[] {
  const files = Array.isArray(details?.files) ? details.files.map((f) => (f as { path?: unknown } | null)?.path) : [details?.path];
  return files.filter((p): p is string => typeof p === "string");
}

/** Each edit as a call of its own, for hooks that know only calls with one file. */
export function singleEdits(args: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(args.changes) || args.changes.length === 0) return [args];
  return allChanges(args).map((c) => ({ ...(args.path !== undefined ? { path: args.path } : {}), ...(c as Record<string, unknown>) }));
}

interface FilePlan {
  path: string;
  shown: string;
  /** The bytes as they were. */
  raw: Buffer;
  before: string;
  text: string;
  crlf: boolean;
  replacements: number;
}

/** Work out every edit without writing. All misses are reported at once. */
async function plan(changes: readonly Change[], state: ToolSessionState, strict: boolean): Promise<{ files: FilePlan[]; results: (EditResult & { file: FilePlan })[] }> {
  const files = new Map<string, FilePlan | ToolError>();
  const results: (EditResult & { file: FilePlan })[] = [];
  const problems: { at: number; error: ToolError }[] = [];
  for (const [i, c] of changes.entries()) {
    const path = resolvePath(state.root, c.path);
    const shown = displayPath(state.root, path);
    let file = files.get(path);
    if (!file) {
      file = await open(path, shown, state, strict).catch((e: unknown) => (e instanceof ToolError ? e : new ToolError(`Could not read ${shown}: ${(e as Error).message}`)));
      files.set(path, file);
      if (file instanceof ToolError) problems.push({ at: i, error: file });
    }
    if (file instanceof ToolError) continue;
    try {
      const lf = (s: string) => (file.crlf ? s.replaceAll("\r\n", "\n") : s);
      const r = applyEdit(file.text, lf(c.old_string), lf(c.new_string), c.replace_all ?? false, shown);
      // An edit above moves the places of those before it.
      const by = r.text.length - file.text.length;
      for (const earlier of results) {
        if (earlier.file !== file || earlier.firstStart < r.firstStart) continue;
        earlier.firstStart = Math.max(0, earlier.firstStart + by);
        earlier.firstEnd = Math.max(earlier.firstStart, earlier.firstEnd + by);
      }
      file.text = r.text;
      file.replacements += r.replacements;
      results.push({ ...r, file });
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      problems.push({ at: i, error });
    }
  }
  if (problems.length > 0) {
    if (changes.length === 1) throw problems[0]!.error;
    throw new ToolError(`Nothing was changed: ${problems.length} of ${changes.length} edits cannot be made.\n\n${problems.map((p) => `changes[${p.at}]: ${p.error.message}`).join("\n\n")}`);
  }
  return { files: [...files.values()] as FilePlan[], results };
}

async function open(path: string, shown: string, state: ToolSessionState, strict: boolean): Promise<FilePlan> {
  const info = await stat(path).catch(() => undefined);
  if (!info) throw new ToolError(`${shown} does not exist. Use write to create it.`);
  if (info.isDirectory()) throw new ToolError(`${shown} is a folder, not a file.`);
  if (strict) state.files.assertFresh(path, shown);
  const raw = await readFile(path);
  if (looksBinary(raw)) throw new ToolError(`${shown} is a binary file and cannot be edited.`);
  const text = raw.toString("utf8");
  // Work on LF text when the file consistently uses CRLF, so a model that writes "\n" still
  // matches. The file is written back with CRLF.
  const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  const before = crlf ? text.replaceAll("\r\n", "\n") : text;
  return { path, shown, raw, before, text: before, crlf, replacements: 0 };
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
function excerpt(text: string, start: number, end: number, max = SHOW_LINES): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "" && lines.length > 1) lines.pop();
  const total = lines.length;
  const firstLine = lineAt(text, start);
  const lastLine = end > start ? lineAt(text, end - 1) : firstLine;
  const from = Math.max(1, firstLine - 1);
  const to = Math.min(total, lastLine + 1);
  if (to - from + 1 <= max) return numbered(lines, from, to);
  return `${numbered(lines, from, from + max - 1)}\n… (${to - from + 1 - max} more edited lines)`;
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
