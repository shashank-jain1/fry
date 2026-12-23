import type { DiffLine, ToolCallPart } from "@fry/core";
import { type Component, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatDuration, shortenPath } from "./format.js";
import type { Theme } from "./theme.js";

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** What a card needs from a `tool.result` event. */
export interface ToolResultInfo {
  callId?: string;
  name?: string;
  content: string;
  details?: Record<string, unknown>;
  isError: boolean;
  durationMs: number;
}

/** Lines of live output kept while a shell command runs. */
const LIVE_TAIL = 5;
/** Diff lines shown in an edit or write card. */
const DIFF_LINES = 12;
/** Output lines a successful command may show; longer output stays hidden. */
const SHORT_OUTPUT = 3;
/** Durations line up at this column unless the label is longer. */
const ALIGN = 72;
const MAX_LIVE_CHARS = 8_192;

// ── small helpers, shared with the other views ───────────────────

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** One line as a terminal would show it: after carriage returns, without escapes or control characters. */
export function cleanLine(line: string): string {
  let s = line.replace(/\r+$/, "");
  const cr = s.lastIndexOf("\r");
  if (cr >= 0) s = s.slice(cr + 1);
  return stripTerminalSequences(s)
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** Output split into clean lines, without blank lines at either end. */
export function outputLines(text: string): string[] {
  const lines = text.split("\n").map(cleanLine);
  while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
  while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
  return lines;
}

/**
 * Shell output without the trailing status notes the bash tool adds for the model, such as
 * "[exit code 1]" or "[timed out after 120s]"; the card shows the status itself.
 */
export function shellOutputLines(text: string): string[] {
  const lines = outputLines(text);
  while (lines.length > 0 && (lines.at(-1)!.trim() === "" || /^\[[^\]]*\]$/.test(lines.at(-1)!.trim()))) lines.pop();
  const kept = lines.filter((l) => l.trim() !== "(no output)");
  while (kept.length > 0 && kept[0]!.trim() === "") kept.shift();
  while (kept.length > 0 && kept.at(-1)!.trim() === "") kept.pop();
  return kept;
}

/** `left` with `right` aligned at a fixed column, or right after it when it is longer. Cut to `width`. */
export function alignRight(left: string, right: string, width: number): string {
  const lw = visibleWidth(left);
  if (!right) return lw > width ? truncateToWidth(left, width) : left;
  const rw = visibleWidth(right);
  if (lw + 2 + rw <= width) {
    const target = Math.min(width, Math.max(ALIGN, lw + 2 + rw));
    return left + " ".repeat(target - lw - rw) + right;
  }
  const room = width - rw - 2;
  if (room < 12) return truncateToWidth(left, width);
  return `${truncateToWidth(left, room, "…", true)}  ${right}`;
}

/** The dim gutter that tool output hangs from. */
export function gutter(t: Theme): string {
  return `   ${t.fg("faint", "│")} `;
}

// ── diffs ─────────────────────────────────────────────────────────

type DiffRow = { line: DiffLine } | { gap: true };

function isDiffLine(v: unknown): v is DiffLine {
  const o = obj(v);
  return !!o && (o.kind === "add" || o.kind === "del" || o.kind === "context") && typeof o.text === "string";
}

/** The files an edit is about: from its result, or as asked for. */
function files(args: Record<string, unknown>, details: Record<string, unknown>): string[] {
  const list = Array.isArray(details.files) ? details.files : Array.isArray(args.changes) ? args.changes : [args];
  return [...new Set(list.map((c) => str(obj(c)?.path) ?? str(args.path)).filter((p): p is string => Boolean(p)))];
}

/** A coloured diff with line numbers, at most `max` lines, then a count of the rest. */
export function renderDiff(t: Theme, diff: Record<string, unknown>, max = DIFF_LINES): string[] {
  const hunks = Array.isArray(diff.hunks) ? diff.hunks.filter((h): h is unknown[] => Array.isArray(h)) : [];
  const rows: DiffRow[] = [];
  for (const hunk of hunks) {
    const lines = hunk.filter(isDiffLine);
    if (lines.length === 0) continue;
    if (rows.length > 0) rows.push({ gap: true });
    for (const line of lines) rows.push({ line });
  }
  if (rows.length === 0) return [];

  const shown = rows.slice(0, max);
  while (shown.length > 0 && "gap" in shown.at(-1)!) shown.pop();
  const numberOf = (l: DiffLine) => (l.kind === "del" ? l.oldNo : (l.newNo ?? l.oldNo));
  const w = Math.max(1, ...shown.map((r) => ("line" in r ? String(numberOf(r.line) ?? "").length : 1)));

  const out = shown.map((row) => {
    if ("gap" in row) return t.fg("faint", `${" ".repeat(w)} ⋮`);
    const l = row.line;
    const no = numberOf(l);
    const label = t.fg("faint", (no === undefined ? "" : String(no)).padStart(w));
    const text = cleanLine(l.text);
    if (l.kind === "add") return `${label} ${t.fg("success", `+ ${text}`)}`;
    if (l.kind === "del") return `${label} ${t.fg("error", `- ${text}`)}`;
    return `${label} ${t.fg("muted", `  ${text}`)}`;
  });

  const changed = (list: DiffRow[]) => list.filter((r) => "line" in r && r.line.kind !== "context").length;
  const totalChanged = (num(diff.added) ?? 0) + (num(diff.removed) ?? 0) || changed(rows);
  const more = Math.max(rows.length - shown.length, totalChanged - changed(shown));
  if (more > 0) out.push(t.fg("faint", `… ${plural(more, "more line")}`));
  return out;
}

// ── tool cards ──────────────────────────────────────────────────────

/**
 * One tool call: a header line with a status glyph, the tool, a short label and the
 * duration, and under it a little detail on a dim gutter: live shell output, a diff, or the
 * first line of an error.
 *
 * Once finished, a card is drawn only from the call and its logged result, so a replay draws
 * exactly what the live session drew.
 */
export class ToolCardView implements Component {
  readonly callId: string;
  private name: string;
  private call?: ToolCallPart;
  private result?: ToolResultInfo;
  private unfinished = false;
  private output = "";
  private frame = 0;
  private readonly startedAt = performance.now();
  private awaiting = false;
  private isSpaced: boolean;
  private cache?: { width: number; lines: string[] };

  constructor(
    private readonly theme: Theme,
    init: { callId: string; name: string; call?: ToolCallPart; spaced?: boolean },
  ) {
    this.callId = init.callId;
    this.name = init.call?.name ?? init.name;
    if (init.call) this.call = init.call;
    this.isSpaced = init.spaced ?? false;
  }

  /** A card for a logged call. Without a result the call never finished, e.g. the process died. */
  static fromLogged(theme: Theme, call: ToolCallPart, result: ToolResultInfo | undefined, options: { spaced?: boolean } = {}): ToolCardView {
    const card = new ToolCardView(theme, { callId: call.id, name: call.name, call, ...options });
    if (result) card.finish(result);
    else card.markUnfinished();
    return card;
  }

  /** Whether the card starts with a blank line: true unless it follows another card. */
  get spaced(): boolean {
    return this.isSpaced;
  }

  set spaced(value: boolean) {
    if (value === this.isSpaced) return;
    this.isSpaced = value;
    this.invalidate();
  }

  get running(): boolean {
    return !this.result && !this.unfinished;
  }

  get toolName(): string {
    return this.name;
  }

  setCall(call: ToolCallPart): void {
    this.call = call;
    this.name = call.name;
    this.invalidate();
  }

  /** Live output from the tool; only the last few lines are kept. */
  appendProgress(text: string): void {
    if (!this.running || !text) return;
    this.output += text;
    if (this.output.length > MAX_LIVE_CHARS) this.output = this.output.slice(-MAX_LIVE_CHARS);
    this.invalidate();
  }

  setAwaitingApproval(awaiting: boolean): void {
    if (awaiting === this.awaiting) return;
    this.awaiting = awaiting;
    this.invalidate();
  }

  finish(result: ToolResultInfo): void {
    this.result = result;
    if (result.name && !this.call) this.name = result.name;
    this.unfinished = false;
    this.awaiting = false;
    this.output = "";
    this.invalidate();
  }

  markUnfinished(): void {
    if (this.result) return;
    this.unfinished = true;
    this.awaiting = false;
    this.output = "";
    this.invalidate();
  }

  /** Advance the spinner. Called from the app's ticker. */
  tick(): void {
    if (!this.running) return;
    this.frame++;
    this.invalidate();
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines;
    const lines = this.draw(width).map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width) : l));
    this.cache = { width, lines };
    return lines;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  private draw(width: number): string[] {
    const t = this.theme;
    const r = this.result;
    const glyph = this.running
      ? t.fg("accent", SPINNER[this.frame % SPINNER.length]!)
      : this.unfinished
        ? t.fg("warning", "■")
        : r!.isError
          ? t.fg("error", "✗", { bold: true })
          : t.fg("success", "✓", { bold: true });

    const { main, meta } = this.label();
    if (this.awaiting) meta.push(t.fg("warning", "awaiting approval"));
    const sep = t.fg("faint", " · ");
    const facts = meta.map((m) => (m.includes("\x1b[") ? m : t.fg("muted", m)));
    const label = [main ? t.fg("text", main) : t.fg("faint", "…"), ...facts].join(sep);
    const left = ` ${glyph} ${t.fg("text", this.name.padEnd(5), { bold: true })} ${label}`;

    let duration = "";
    if (r) duration = formatDuration(r.durationMs);
    else if (this.running) {
      const elapsed = performance.now() - this.startedAt;
      if (elapsed >= 1000) duration = formatDuration(Math.floor(elapsed / 100) * 100);
    }

    const lines = this.isSpaced ? [""] : [];
    lines.push(alignRight(left, duration ? t.fg("faint", duration) : "", width));
    const g = gutter(t);
    for (const body of this.body()) lines.push(g + body);
    return lines;
  }

  /** The short description after the tool name, and extra facts shown after it. */
  private label(): { main: string; meta: string[] } {
    const t = this.theme;
    const a = this.call?.args ?? {};
    const r = this.result;
    const d = r?.details ?? {};
    const ok = r !== undefined && !r.isError;
    const meta: string[] = [];
    const path = (v: unknown) => {
      const p = str(v);
      return p ? shortenPath(p) : "";
    };

    switch (this.name) {
      case "read": {
        const lines = num(d.lines);
        const total = num(d.total);
        if (ok && lines !== undefined) meta.push(total !== undefined && total > lines ? `${lines} of ${plural(total, "line")}` : plural(lines, "line"));
        return { main: path(a.path) || path(d.path), meta };
      }
      case "edit":
      case "write": {
        const diff = obj(d.diff);
        if (ok) {
          if (this.name === "write" && d.created === true) meta.push("new");
          const added = num(diff?.added) ?? (this.name === "write" && d.created === true ? num(d.lines) : undefined);
          const removed = num(diff?.removed);
          if (added !== undefined || removed !== undefined) {
            meta.push(`${t.fg("success", `+${added ?? 0}`)} ${t.fg("error", `−${removed ?? 0}`)}`);
          }
          const replacements = num(d.replacements);
          if (replacements !== undefined && replacements > 1) meta.push(`${replacements} replacements`);
        }
        const many = files(a, d);
        if (many.length > 1) return { main: `${many.length} files`, meta };
        return { main: path(many[0]) || path(d.path), meta };
      }
      case "bash": {
        if (d.background === true || (!r && a.background === true)) meta.push("background");
        return { main: oneLine(str(a.description) || str(a.command) || str(d.command) || ""), meta };
      }
      case "grep": {
        if (ok) {
          const matches = num(d.matches);
          const files = num(d.files);
          const more = d.truncated === true ? "+" : "";
          if (d.mode === "files" && files !== undefined) meta.push(files === 0 ? "no files" : `${files}${more} file${files === 1 ? "" : "s"}`);
          else if (matches !== undefined) {
            meta.push(matches === 0 ? "no matches" : `${matches}${more} match${matches === 1 ? "" : "es"}`);
            if (matches > 0 && files !== undefined && files > 1) meta.push(`${files} files`);
          }
        }
        const pattern = str(a.pattern);
        const where = str(a.path);
        return { main: `${pattern !== undefined ? `"${oneLine(pattern)}"` : ""}${where ? ` in ${shortenPath(where)}` : ""}`, meta };
      }
      case "glob": {
        const count = num(d.count);
        if (ok && count !== undefined) meta.push(count === 0 ? "no files" : `${count}${d.truncated === true ? "+" : ""} file${count === 1 ? "" : "s"}`);
        const where = str(a.path);
        return { main: `${oneLine(str(a.pattern) ?? "")}${where ? ` in ${shortenPath(where)}` : ""}`, meta };
      }
      case "todo": {
        const todos = this.todos();
        if (!todos) return { main: "", meta };
        const done = todos.filter((x) => x.status === "completed").length;
        if (done > 0) meta.push(`${done} done`);
        return { main: plural(todos.length, "task"), meta };
      }
      case "task": {
        if (d.background === true) meta.push("goes on by itself");
        const what = typeof a.description === "string" ? a.description : summarizeArgs(a);
        return { main: [typeof d.helper === "string" ? d.helper : "", typeof a.agent === "string" ? a.agent : "explore", what].filter(Boolean).join(" · "), meta };
      }
      default:
        return { main: summarizeArgs(a), meta };
    }
  }

  private todos(): { content: string; status: string }[] | undefined {
    const list = this.result?.details?.todos ?? this.call?.args.todos;
    if (!Array.isArray(list)) return undefined;
    return list.flatMap((x) => {
      const o = obj(x);
      return o && typeof o.content === "string" ? [{ content: o.content, status: str(o.status) ?? "pending" }] : [];
    });
  }

  /** Lines under the header, without the gutter. */
  private body(): string[] {
    const t = this.theme;
    if (this.unfinished) return [t.fg("warning", "did not finish")];
    const r = this.result;
    if (!r) {
      if (this.name !== "bash") return [];
      return shellOutputLines(this.output).slice(-LIVE_TAIL).map((l) => t.fg("muted", l));
    }
    const d = r.details ?? {};

    if (this.name === "bash" && (d.exitCode !== undefined || d.timedOut === true || d.interrupted === true || d.background === true)) {
      return this.shellBody(r);
    }
    if (r.isError) {
      const first = outputLines(r.content).find((l) => l.trim() !== "");
      return first ? [t.fg("error", first.trim())] : [];
    }
    if (this.name === "edit" || this.name === "write") {
      const diff = obj(d.diff);
      if (Array.isArray(d.files)) {
        // Each file's change under its name, all of them within the room one change gets.
        const list = d.files.map(obj).filter((f): f is Record<string, unknown> => f !== undefined);
        const room = Math.max(3, Math.floor(DIFF_LINES / list.length));
        return list.flatMap((f) => [`${t.fg("text", shortenPath(str(f.path) ?? ""))} ${t.fg("success", `+${num(obj(f.diff)?.added) ?? 0}`)} ${t.fg("error", `−${num(obj(f.diff)?.removed) ?? 0}`)}`, ...renderDiff(t, obj(f.diff) ?? {}, room)]);
      }
      return diff ? renderDiff(t, diff) : [];
    }
    if (this.name === "todo") {
      const current = this.todos()?.find((x) => x.status === "in_progress");
      return current ? [`${t.fg("accent", "▸", { bold: true })} ${t.fg("text", oneLine(current.content))}`] : [];
    }
    return [];
  }

  private shellBody(r: ToolResultInfo): string[] {
    const t = this.theme;
    const d = r.details ?? {};
    if (d.background === true) {
      const job = str(d.jobId) ?? (num(d.jobId) !== undefined ? String(d.jobId) : undefined);
      const log = str(d.logPath);
      const parts = [job ? `background job ${job}` : "running in the background", ...(log ? [`log ${shortenPath(log)}`] : [])];
      return [t.fg("faint", parts.join(" · "))];
    }
    const code = d.exitCode === null ? null : num(d.exitCode);
    const status =
      d.timedOut === true ? "timed out" : d.interrupted === true ? "interrupted" : code === null ? "killed" : code !== undefined && code !== 0 ? `exit code ${code}` : undefined;
    const lines = shellOutputLines(r.content);
    const failed = r.isError || status !== undefined;
    const out: string[] = [];
    if (failed) {
      const tail = lines.slice(-LIVE_TAIL);
      if (lines.length > tail.length) out.push(t.fg("faint", `… ${plural(lines.length - tail.length, "earlier line")}`));
      for (const l of tail) out.push(t.fg("muted", l));
      out.push(t.fg("error", status ?? "failed"));
    } else if (lines.length > 0 && lines.length <= SHORT_OUTPUT) {
      for (const l of lines) out.push(t.fg("muted", l));
    }
    return out;
  }
}

/** A one-line summary of arguments for tools without a dedicated label. */
function summarizeArgs(args: Record<string, unknown>): string {
  const first = Object.values(args).find((v) => typeof v === "string" && v.trim() !== "");
  if (typeof first === "string") return oneLine(first);
  const json = JSON.stringify(args);
  return json === "{}" ? "" : json;
}
