import type { EventOf, LoggedEvent, Part, PermissionMode, StopReason, Usage } from "@fry/core";
import { addUsage, promptTokens, ZERO_USAGE } from "@fry/core";
import { type Component, Markdown, mixColors, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatCost, formatDuration, formatPercent, formatTokens, modelLabel } from "./format.js";
import type { Palette, Theme } from "./theme.js";
import { gutter, plural, shellOutputLines } from "./tools.js";

/** Pad or cut a styled line to exactly `width` columns. */
function fit(line: string, width: number): string {
  const w = visibleWidth(line);
  return w > width ? truncateToWidth(line, width) : line + " ".repeat(width - w);
}

/** Base for components that cache their lines per width. */
abstract class Cached implements Component {
  private cache?: { width: number; lines: string[] };
  protected abstract draw(width: number): string[];

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines;
    const lines = this.draw(width).map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width) : l));
    this.cache = { width, lines };
    return lines;
  }

  invalidate(): void {
    this.cache = undefined;
  }
}

// ── attachments ─────────────────────────────────────────────────

const ATTACHMENT_START = '\n\n<file path="';

/** The block an `@path` mention adds to a message. `splitAttachments` reads it back. */
export function attachmentBlock(path: string, content: string): string {
  return `<file path="${path.replace(/"/g, "&quot;")}">\n${content.replace(/\n$/, "")}\n</file>`;
}

export interface Attachment {
  path: string;
  lines: number;
}

/**
 * Split a logged user message into what the user typed and the files attached with `@path`,
 * so the transcript shows the message as typed.
 */
export function splitAttachments(full: string): { text: string; files: Attachment[] } {
  // Context added by hooks goes to the model only; the transcript shows what was typed.
  const text = full
    .replace(/\n\n<assumption-rejected>[\s\S]*<\/assumption-rejected>/, "")
    .replace(/\n\n<hook-context>\n[\s\S]*\n<\/hook-context>$/, "")
    .replace(/\n\n<command-expansion name="[^"]*">\n[\s\S]*?\n<\/command-expansion>/, "");
  const start = text.indexOf(ATTACHMENT_START);
  if (start < 0) return { text, files: [] };
  const files: Attachment[] = [];
  const blocks = text.slice(start + 2).split(/\n\n(?=<file path=")/);
  for (const block of blocks) {
    const m = /^<file path="([^"\n]*)">\n([\s\S]*)\n<\/file>$/.exec(block);
    if (!m) return { text, files: [] };
    files.push({ path: m[1]!.replace(/&quot;/g, '"'), lines: m[2] ? m[2].split("\n").length : 0 });
  }
  return { text: text.slice(0, start), files };
}

/** A Stop hook's reason for sending the model back to work, logged as a user message. */
export function hookFeedback(text: string): { event: string; text: string } | undefined {
  const m = /^<hook-feedback event="([^"]+)">\n([\s\S]*)\n<\/hook-feedback>$/.exec(text);
  return m ? { event: m[1]!, text: m[2]! } : undefined;
}

export class UserMessageView extends Cached {
  constructor(
    private readonly theme: Theme,
    private readonly text: string,
  ) {
    super();
  }

  protected draw(width: number): string[] {
    const t = this.theme;
    const inner = Math.max(width - 4, 10);
    const { text, files } = splitAttachments(this.text);
    const wrapped = text.split("\n").flatMap((line) => (line ? wrapTextWithAnsi(line, inner) : [""]));
    const bg = (s: string) => t.style(fit(s, width), { bg: t.palette.userBg });
    return [
      "",
      ...wrapped.map((line, i) => bg(`${i === 0 ? t.fg("user", " › ", { bold: true }) : "   "}${t.fg("text", line)}`)),
      ...files.map((f) => bg(`   ${t.fg("muted", `⎿ ${f.path}`)}${t.fg("faint", ` · ${plural(f.lines, "line")}`)}`)),
    ];
  }
}

/** The footer under the last reply of a turn: the whole turn's time, steps, tokens and cost. */
export interface AssistantFooter {
  model: string;
  usage: Usage;
  durationMs: number;
  /** Model calls in the turn. */
  steps?: number;
  toolCalls?: number;
  /** Set when the turn stopped before the model answered, e.g. "interrupted". */
  ended?: string;
}

/** What a finished reply needs from its `assistant.message` event. */
export type AssistantResult = Pick<EventOf<"assistant.message">, "parts" | "stopReason" | "error" | "thinkingMs">;

/**
 * One assistant reply. While streaming it shows the live tail of the model's thinking,
 * then the Markdown answer. Tool calls are drawn as separate cards. The last reply of a turn
 * gets a one-line footer with timing, tokens, cache hits and cost for the whole turn; a reply
 * that only called tools draws nothing at all.
 */
export class AssistantMessageView implements Component {
  private thinking = "";
  private text = "";
  private renderedText = "";
  private readonly markdown: Markdown;
  private footer?: AssistantFooter;
  private stop?: { reason: StopReason; error?: string };
  private thinkingStarted?: number;
  private thinkingMs?: number;
  private cache?: { width: number; lines: string[] };

  constructor(
    private readonly theme: Theme,
    private readonly options: { showThinking: () => boolean },
  ) {
    this.markdown = new Markdown("", 0, 0, theme.markdown(), { color: (s) => theme.fg("text", s) });
  }

  /** A finished reply. Pass the turn's footer for the last reply of a turn. */
  static fromEvent(theme: Theme, event: AssistantResult, options: { showThinking: () => boolean }, footer?: AssistantFooter): AssistantMessageView {
    const view = new AssistantMessageView(theme, options);
    view.finish(event, footer);
    return view;
  }

  private load(parts: Part[]): void {
    for (const part of parts) {
      if (part.type === "thinking") this.thinking += part.text;
      else if (part.type === "text") this.text += part.text;
    }
  }

  appendThinking(delta: string): void {
    this.thinkingStarted ??= performance.now();
    this.thinking += delta;
    this.invalidate();
  }

  appendText(delta: string): void {
    if (this.thinkingStarted !== undefined && this.thinkingMs === undefined) {
      this.thinkingMs = Math.round(performance.now() - this.thinkingStarted);
    }
    this.text += delta;
    this.invalidate();
  }

  /**
   * The reply is complete. The logged parts replace what was streamed, and the logged
   * thinking time replaces the local estimate, so a replay draws the same lines.
   */
  finish(result: AssistantResult, footer?: AssistantFooter): void {
    this.thinking = "";
    this.text = "";
    this.load(result.parts);
    this.thinkingMs = result.thinkingMs;
    this.stop = { reason: result.stopReason, ...(result.error ? { error: result.error } : {}) };
    if (footer) this.footer = footer;
    else delete this.footer;
    this.invalidate();
  }

  get finished(): boolean {
    return this.stop !== undefined;
  }

  /** True while the reply has nothing to show: no text, no thinking, no footer. */
  get empty(): boolean {
    return !this.thinking.trim() && !this.text.trim() && !this.footer && this.statusLine() === undefined;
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

  private statusLine(): string | undefined {
    const t = this.theme;
    switch (this.stop?.reason) {
      case "error":
        return `${t.fg("error", "✗", { bold: true })} ${t.fg("error", this.stop.error ?? "The request failed.")}`;
      case "aborted":
        return `${t.fg("warning", "■")} ${t.fg("warning", "Interrupted")}`;
      case "length":
        return `${t.fg("warning", "…")} ${t.fg("warning", "Stopped at the output limit")}`;
      default:
        return undefined;
    }
  }

  private draw(width: number): string[] {
    if (this.empty) return [];
    const t = this.theme;
    const lines: string[] = [""];
    const inner = Math.max(width - 2, 10);

    if (this.thinking.trim()) {
      const streamingThought = !this.finished && !this.text.trim();
      if (streamingThought || this.options.showThinking()) {
        lines.push(`${t.fg("thinking", "✻", { bold: true })} ${t.fg("thinking", streamingThought ? "Thinking…" : "Thinking", { italic: true })}`);
        const wrapped = this.thinking.trim().split("\n").flatMap((l) => (l ? wrapTextWithAnsi(l, inner) : []));
        const shown = streamingThought ? wrapped.slice(-3) : wrapped;
        for (const l of shown) lines.push(`  ${t.fg("muted", l, { italic: true })}`);
      } else {
        const took = this.thinkingMs !== undefined && this.thinkingMs > 0 ? ` for ${formatDuration(this.thinkingMs)}` : "";
        lines.push(`${t.fg("thinking", "✻")} ${t.fg("faint", `Thought${took} · /thinking to show`, { italic: true })}`);
      }
    }

    if (this.text.trim()) {
      if (this.renderedText !== this.text) {
        // Parse once per frame, not once per delta.
        this.markdown.setText(this.text);
        this.renderedText = this.text;
      }
      const body = this.markdown.render(inner);
      body.forEach((l, i) => lines.push(`${i === 0 ? t.fg("accent", "●", { bold: true }) : " "} ${l}`));
    }

    const status = this.statusLine();
    if (status) lines.push(status);
    if (this.footer) lines.push(`  ${t.fg("faint", footerText(this.footer))}`);
    return lines;
  }
}

/** A footer for one reply on its own. */
export function footerFromEvent(event: EventOf<"assistant.message">): AssistantFooter {
  return { model: event.model, usage: event.usage, durationMs: event.durationMs, steps: 1, toolCalls: countToolCalls(event.parts) };
}

function countToolCalls(parts: readonly Part[]): number {
  return parts.filter((p) => p.type === "toolCall").length;
}

/**
 * Sum up the turn that ends with the reply at `finalIndex`: every reply since the last user
 * message, their usage and tool calls, and the wall time from that message to this reply.
 * Pure, so the live view and a replay draw the same footer.
 */
export function turnSummary(events: readonly LoggedEvent[], finalIndex: number): AssistantFooter | undefined {
  const at = events[finalIndex];
  if (at?.type === "turn.ended") {
    // A turn that stopped early: sum its steps up to the last reply, time it to the end.
    let last = -1;
    for (let i = finalIndex - 1; i >= 0 && events[i]!.type !== "user.message"; i--) {
      if (events[i]!.type === "assistant.message") {
        last = i;
        break;
      }
    }
    const summary = last >= 0 ? turnSummary(events, last) : undefined;
    if (!summary) return undefined;
    const startTs = events[last]!.ts - 0;
    let userTs = startTs;
    for (let i = last - 1; i >= 0; i--) {
      if (events[i]!.type === "user.message") {
        userTs = events[i]!.ts;
        break;
      }
    }
    return { ...summary, durationMs: Math.max(0, at.ts - userTs), ended: END_LABELS[at.reason] ?? at.reason };
  }
  const final = at;
  if (final?.type !== "assistant.message") return undefined;
  let start = -1;
  for (let i = finalIndex - 1; i >= 0; i--) {
    if (events[i]!.type === "user.message") {
      start = i;
      break;
    }
  }
  if (start < 0) return footerFromEvent(final);
  let usage = ZERO_USAGE;
  let steps = 0;
  let toolCalls = 0;
  for (let i = start + 1; i <= finalIndex; i++) {
    const e = events[i]!;
    if (e.type !== "assistant.message") continue;
    usage = addUsage(usage, e.usage);
    steps++;
    toolCalls += countToolCalls(e.parts);
  }
  return { model: final.model, usage, durationMs: Math.max(0, final.ts - events[start]!.ts), steps, toolCalls };
}

const END_LABELS: Record<string, string> = {
  interrupted: "interrupted",
  error: "stopped by an error",
  "step-limit": "stopped at the step limit",
  budget: "stopped by the budget",
  repeated: "stopped: repeated calls",
};

/** The summary line for a turn that ended without a final reply. */
export class TurnFooterView extends Cached {
  constructor(
    private readonly theme: Theme,
    private readonly footer: AssistantFooter,
  ) {
    super();
  }

  protected draw(): string[] {
    return ["", `  ${this.theme.fg("faint", footerText(this.footer))}`];
  }
}

/** One line from Fry about the work: what was checked, or that it goes on (Phase 12). */
export class WorkLineView extends Cached {
  constructor(
    private readonly theme: Theme,
    private readonly tone: "good" | "warn" | "bad" | "plain",
    private readonly text: string,
  ) {
    super();
  }

  protected draw(width: number): string[] {
    const color = { good: "success", warn: "warning", bad: "error", plain: "faint" } as const;
    return wrapTextWithAnsi(this.text, Math.max(width - 2, 10)).map((l) => `  ${this.theme.fg(color[this.tone], l)}`);
  }
}

function footerText(f: AssistantFooter): string {
  const parts = [modelLabel(f.model), formatDuration(f.durationMs)];
  if (f.steps !== undefined && f.steps > 1) parts.push(plural(f.steps, "step"));
  if (f.toolCalls) parts.push(plural(f.toolCalls, "tool call"));
  const prompt = promptTokens(f.usage);
  if (prompt + f.usage.output > 0) {
    parts.push(`${formatTokens(prompt)} in · ${formatTokens(f.usage.output)} out`);
    if (prompt > 0) parts.push(`cache ${formatPercent(f.usage.cacheRead / prompt)}`);
  }
  if (f.usage.cost > 0) parts.push(formatCost(f.usage.cost));
  if (f.ended) parts.push(f.ended);
  return parts.join(" · ");
}

export type NoticeLevel = "info" | "success" | "warning" | "error";

/** A line from Fry itself: command output, help, errors. */
export class NoticeView extends Cached {
  constructor(
    private readonly theme: Theme,
    private readonly level: NoticeLevel,
    private readonly text: string,
  ) {
    super();
  }

  protected draw(width: number): string[] {
    const t = this.theme;
    const icon = { info: t.fg("accent", "ℹ"), success: t.fg("success", "✓"), warning: t.fg("warning", "!"), error: t.fg("error", "✗") }[this.level];
    const out: string[] = [""];
    this.text.split("\n").forEach((line, i) => {
      const wrapped = line ? wrapTextWithAnsi(line, Math.max(width - 2, 10)) : [""];
      wrapped.forEach((w, j) => out.push(`${i === 0 && j === 0 ? icon : " "} ${w}`));
    });
    return out;
  }
}

// ── modes and shell commands ────────────────────────────────────

/** Status-line colour for each permission mode. */
export const MODE_COLORS: Record<PermissionMode, keyof Palette> = {
  plan: "link",
  ask: "muted",
  "auto-edit": "warning",
  auto: "thinking",
  full: "error",
  unrestricted: "error",
};

export const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  plan: "read-only: no edits, only read-only commands",
  ask: "asks before edits and commands",
  "auto-edit": "edits files without asking; asks before commands",
  auto: "like auto-edit, but a guardian model reviews what would ask, and asks you only when unsure",
  full: "runs everything without asking",
  unrestricted: "no questions and no limits at all, for this session",
};

export function modeBadge(t: Theme, mode: PermissionMode): string {
  return t.fg(MODE_COLORS[mode] ?? "muted", `» ${mode}`, { bold: mode === "full" || mode === "unrestricted" });
}

/** A permission mode change. Consecutive changes update one line instead of adding more. */
export class ModeNoticeView extends Cached {
  constructor(
    private readonly theme: Theme,
    private current: PermissionMode,
  ) {
    super();
  }

  get mode(): PermissionMode {
    return this.current;
  }

  setMode(mode: PermissionMode): void {
    if (mode === this.current) return;
    this.current = mode;
    this.invalidate();
  }

  protected draw(): string[] {
    const t = this.theme;
    const description = MODE_DESCRIPTIONS[this.current];
    return ["", `${modeBadge(t, this.current)} ${t.fg("faint", `mode${description ? ` · ${description}` : ""}`)}`];
  }
}

/** Output lines a `!command` shows in the transcript. */
const SHELL_TAIL = 5;

/** A command the user ran with "!": the command, the end of its output and a failing exit code. */
export class ShellView extends Cached {
  constructor(
    private readonly theme: Theme,
    private readonly command: string,
    private readonly output: string,
    private readonly exitCode: number | null,
  ) {
    super();
  }

  protected draw(): string[] {
    const t = this.theme;
    const ok = this.exitCode === 0;
    const out = ["", ` ${t.fg("user", "!", { bold: true })} ${t.fg("text", this.command.replace(/\s+/g, " ").trim(), { bold: true })}`];
    const lines = shellOutputLines(this.output);
    const tail = lines.slice(-SHELL_TAIL);
    const g = gutter(t);
    if (lines.length > tail.length) out.push(g + t.fg("faint", `… ${plural(lines.length - tail.length, "earlier line")}`));
    for (const l of tail) out.push(g + t.fg("muted", l));
    if (!ok) {
      const why = this.exitCode !== null ? `exit code ${this.exitCode}` : /\[interrupted\]\s*$/.test(this.output) ? "interrupted" : /\[timed out[^\]]*\]\s*$/.test(this.output) ? "timed out" : "failed";
      out.push(g + t.fg("error", why));
    }
    return out;
  }
}

// ── working indicator ───────────────────────────────────────────

/** One cell of hot oil: still, a bubble forming, rising, popping. */
const BUBBLE = ["⣀", "⣀", "⣀", "⣀", "⣤", "⠶", "⠛", "⠉", "⠁", "⠀"];
/** Where each cell starts in that cycle, so bubbles rise at different times. */
const BUBBLE_SEEDS = [0, 5, 2, 7, 3, 9];

/** A small pan of sizzling oil: the working line's animation. */
export function sizzle(theme: Theme, frame: number): string {
  const cells = BUBBLE_SEEDS.map((seed, i) => {
    const stage = (frame + seed) % BUBBLE.length;
    const ch = BUBBLE[stage]!;
    // Oil glows ember; a bubble turns gold as it rises.
    const k = stage < 4 ? 0.15 + 0.1 * Math.sin((frame + i) / 2) : Math.min(1, (stage - 3) / 4);
    return theme.style(ch, { fg: mixColors(theme.palette.ember, theme.palette.gold, Math.max(0, k)) });
  });
  return `${theme.fg("faint", "╰")}${cells.join("")}${theme.fg("faint", "╯")}`;
}

const VERBS = ["Frying", "Sizzling", "Searing", "Sautéing", "Crisping", "Simmering", "Flambéing", "Toasting", "Whisking", "Plating"];

/** A message that waits while Fry works. */
export interface QueuedLine {
  text: string;
  /** It goes in at the next step; otherwise it starts the next turn. */
  steer: boolean;
  /** How to take it back; shown on the last one. */
  hint?: string;
}

/**
 * The live "working" line: a spinner, a shimmering verb, elapsed time and a running token
 * estimate. It keeps running across the steps of a turn. Only this line changes between
 * frames, so each tick repaints one row.
 */
export class WorkingIndicator implements Component {
  private frame = 0;
  private started = 0;
  private chars = 0;
  private verb = VERBS[0]!;
  private phase: "waiting" | "thinking" | "writing" = "waiting";
  private step = 0;
  private interruptible = true;
  private queued: QueuedLine[] = [];
  private active = false;

  constructor(private readonly theme: Theme) {}

  /** Start the line. `verb` replaces the random cooking verb, e.g. "Running" for a shell command. */
  start(verb?: string): void {
    this.active = true;
    this.started = performance.now();
    this.chars = 0;
    this.frame = 0;
    this.step = 0;
    this.phase = "waiting";
    this.interruptible = verb === undefined;
    this.verb = verb ?? VERBS[Math.floor(Math.random() * VERBS.length)]!;
  }

  stop(): void {
    this.active = false;
    this.queued = [];
  }

  get running(): boolean {
    return this.active;
  }

  tick(): void {
    this.frame++;
  }

  /** A new model call began. */
  setStep(step: number): void {
    this.step = step;
    this.phase = "waiting";
  }

  progress(kind: "text" | "thinking", chars: number): void {
    this.chars += chars;
    this.phase = kind === "thinking" ? "thinking" : "writing";
  }

  setQueued(queued: readonly QueuedLine[]): void {
    this.queued = [...queued];
  }

  render(width: number): string[] {
    if (!this.active) return [];
    const t = this.theme;
    const label = `${this.verb}…`;
    const sweep = (this.frame % (label.length + 8)) - 4;
    const elapsed = formatDuration(Math.round((performance.now() - this.started) / 100) * 100);
    const step = this.step > 1 ? ` · step ${this.step}` : "";
    const tokens = this.chars > 0 ? ` · ↓ ${formatTokens(Math.round(this.chars / 4))} tokens` : "";
    const phase = this.phase === "thinking" ? " · thinking" : "";
    const esc = this.interruptible ? " · esc to interrupt" : "";
    const line = `${sizzle(t, this.frame)} ${t.shimmer(label, sweep)} ${t.fg("faint", `${elapsed}${step}${tokens}${phase}${esc}`)}`;
    const out = ["", truncateToWidth(line, width)];
    for (const [i, q] of this.queued.entries()) {
      const hint = i === this.queued.length - 1 && q.hint ? t.fg("faint", ` · ${q.hint}`) : "";
      const when = t.fg("faint", q.steer ? "↳ at the next step:" : "↳ after this:");
      const room = width - visibleWidth(when) - visibleWidth(hint) - 3;
      out.push(truncateToWidth(`  ${when} ${truncateToWidth(t.fg("muted", q.text.replace(/\s+/g, " ")), Math.max(room, 10))}${hint}`, width));
    }
    return out;
  }

  invalidate(): void {}
}

export interface StatusInfo {
  model: string;
  /** How to show the model: "Claude Sonnet 5.5", or the agent's name for an agent backend. */
  modelName?: string;
  /** For an agent backend: the model the agent reports, e.g. "Opus 5.5". */
  modelDetail?: string;
  /** Where the model comes from: a provider id, or "agent". */
  source?: string;
  effort?: string;
  mode?: PermissionMode;
  contextTokens: number;
  contextWindow: number;
  cacheHitRate: number;
  cost: number;
  session: string;
  /** Nothing leaves this computer. */
  offline?: boolean;
  /** /remote is on: "remote: 1 viewer". */
  remote?: string;
  /** Fry Live is on: "live · Firefox · 42 actions" (Phase 8 §12). */
  live?: string;
}

/** The bottom line: model, effort and permission mode on the left; context, cache and cost on the right. */
export class StatusBar extends Cached {
  private info?: StatusInfo;

  constructor(private readonly theme: Theme) {
    super();
  }

  update(info: StatusInfo): void {
    this.info = info;
    this.invalidate();
  }

  protected draw(width: number): string[] {
    const t = this.theme;
    const i = this.info;
    if (!i) return [""];
    const mode = i.mode ? `  ${modeBadge(t, i.mode)}` : "";
    const brand = t.pill("fry", "ember");
    const name = i.modelName ?? modelLabel(i.model);
    const detail = i.modelDetail ? `${t.fg("faint", " · ")}${t.fg("gold", i.modelDetail)}` : "";
    // The provider, unless the name already says it (the demo model, "Claude…" from anthropic is kept).
    const source = i.source && !name.toLowerCase().includes(i.source.toLowerCase()) ? t.fg("faint", ` · ${i.source}`) : "";
    const left = `${brand} ${t.fg("accent", "◆")} ${t.fg("text", name, { bold: true })}${detail}${source}${i.effort ? t.fg("faint", ` · ${i.effort}`) : ""}${mode}`;

    const ratio = i.contextWindow > 0 ? Math.min(i.contextTokens / i.contextWindow, 1) : 0;
    const cells = 10;
    const filled = Math.round(ratio * cells);
    const meterColor = ratio > 0.8 ? "error" : ratio > 0.5 ? "warning" : "success";
    const meter = t.fg(meterColor, "▰".repeat(filled)) + t.fg("faint", "▱".repeat(cells - filled));
    // Agent backends keep their own context and do not report its size.
    const ctx = i.contextWindow > 0 ? `${t.fg("faint", "ctx")} ${meter} ${t.fg("muted", `${formatPercent(ratio)} of ${formatTokens(i.contextWindow)}`)}` : t.fg("faint", "context kept by the agent");
    const cache = `${t.fg("faint", "cache")} ${t.fg("muted", formatPercent(i.cacheHitRate))}`;
    const cost = t.fg("muted", formatCost(i.cost));
    const sep = t.fg("faint", "  ");

    const remote = i.remote ? t.fg("link", i.remote) : "";
    // Live control is always shown while on, so the user knows Fry can act on the screen.
    const live = i.live ? t.fg(i.live.includes("paused") ? "warning" : "error", i.live, { bold: true }) : "";
    const lead = [...(i.offline ? [t.fg("success", "offline")] : []), ...(live ? [live] : []), ...(remote ? [remote] : [])];
    const full = [...lead, ctx, cache, cost, t.fg("faint", i.session)].join(sep);
    const compact = [...lead, ctx, cost].join(sep);
    for (const right of [full, compact, ...(lead.length > 0 ? [[...lead, cost].join(sep)] : []), ...(live ? [live] : []), cost]) {
      const gap = width - visibleWidth(left) - visibleWidth(right) - 1;
      if (gap >= 2) return [`${left}${" ".repeat(gap)}${right}`];
    }
    return [left];
  }
}
