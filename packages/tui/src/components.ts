import type { EventOf, Part, StopReason, Usage } from "@fry/core";
import { promptTokens } from "@fry/core";
import { type Component, Markdown, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatCost, formatDuration, formatPercent, formatTokens, modelLabel } from "./format.js";
import type { Theme } from "./theme.js";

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
    const wrapped = this.text.split("\n").flatMap((line) => (line ? wrapTextWithAnsi(line, inner) : [""]));
    const bg = (s: string) => t.style(fit(s, width), { bg: t.palette.userBg });
    return [
      "",
      ...wrapped.map((line, i) => bg(`${i === 0 ? t.fg("user", " › ", { bold: true }) : "   "}${t.fg("text", line)}`)),
    ];
  }
}

export interface AssistantFooter {
  model: string;
  usage: Usage;
  durationMs: number;
  stopReason: StopReason;
  error?: string;
  thinkingMs?: number;
}

/**
 * One assistant reply. While streaming it shows the live tail of the model's thinking,
 * then the Markdown answer; when finished, a one-line footer with timing, tokens,
 * cache hits and cost.
 */
export class AssistantMessageView implements Component {
  private thinking = "";
  private text = "";
  private renderedText = "";
  private readonly markdown: Markdown;
  private footer?: AssistantFooter;
  private thinkingStarted?: number;
  private thinkingMs?: number;
  private cache?: { width: number; lines: string[] };

  constructor(
    private readonly theme: Theme,
    private readonly options: { showThinking: () => boolean },
  ) {
    this.markdown = new Markdown("", 0, 0, theme.markdown(), { color: (s) => theme.fg("text", s) });
  }

  static fromEvent(theme: Theme, event: EventOf<"assistant.message">, options: { showThinking: () => boolean }): AssistantMessageView {
    const view = new AssistantMessageView(theme, options);
    view.load(event.parts);
    view.finish(footerFromEvent(event));
    return view;
  }

  private load(parts: Part[]): void {
    for (const part of parts) {
      if (part.type === "thinking") this.thinking += part.text;
      else this.text += part.text;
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

  finish(footer: AssistantFooter, finalParts?: Part[]): void {
    if (finalParts) {
      // The provider's final message is authoritative; deltas may have been partial.
      this.thinking = "";
      this.text = "";
      this.load(finalParts);
    }
    // The logged duration wins over the local estimate, so replays draw the same line.
    if (footer.thinkingMs !== undefined) this.thinkingMs = footer.thinkingMs;
    else if (this.thinkingStarted !== undefined && this.thinkingMs === undefined) {
      this.thinkingMs = Math.round(performance.now() - this.thinkingStarted);
    }
    this.footer = footer;
    this.invalidate();
  }

  get finished(): boolean {
    return this.footer !== undefined;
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
    const lines: string[] = [""];
    const inner = Math.max(width - 2, 10);

    if (this.thinking.trim()) {
      const streamingThought = !this.footer && !this.text;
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

    if (this.text) {
      if (this.renderedText !== this.text) {
        // Parse once per frame, not once per delta.
        this.markdown.setText(this.text);
        this.renderedText = this.text;
      }
      const body = this.markdown.render(inner);
      body.forEach((l, i) => lines.push(`${i === 0 ? t.fg("accent", "●", { bold: true }) : " "} ${l}`));
    }

    if (this.footer) {
      const f = this.footer;
      if (f.stopReason === "error") {
        lines.push(`${t.fg("error", "✗", { bold: true })} ${t.fg("error", f.error ?? "The request failed.")}`);
      } else if (f.stopReason === "aborted") {
        lines.push(`${t.fg("warning", "■")} ${t.fg("warning", "Interrupted")}`);
      } else if (f.stopReason === "length") {
        lines.push(`${t.fg("warning", "…")} ${t.fg("warning", "Stopped at the output limit")}`);
      }
      lines.push(`  ${t.fg("faint", footerText(f))}`);
    }
    return lines;
  }
}

export function footerFromEvent(event: EventOf<"assistant.message">): AssistantFooter {
  return {
    model: event.model,
    usage: event.usage,
    durationMs: event.durationMs,
    stopReason: event.stopReason,
    ...(event.error ? { error: event.error } : {}),
    ...(event.thinkingMs !== undefined ? { thinkingMs: event.thinkingMs } : {}),
  };
}

function footerText(f: AssistantFooter): string {
  const parts = [modelLabel(f.model), formatDuration(f.durationMs)];
  const prompt = promptTokens(f.usage);
  if (prompt + f.usage.output > 0) {
    parts.push(`${formatTokens(prompt)} in · ${formatTokens(f.usage.output)} out`);
    if (prompt > 0) parts.push(`cache ${formatPercent(f.usage.cacheRead / prompt)}`);
  }
  if (f.usage.cost > 0) parts.push(formatCost(f.usage.cost));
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

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const VERBS = ["Frying", "Sizzling", "Searing", "Sautéing", "Crisping", "Simmering", "Flambéing", "Toasting", "Whisking", "Plating"];

/**
 * The live "working" line: a spinner, a shimmering verb, elapsed time and a running token
 * estimate. Only this line changes between frames, so each tick repaints one row.
 */
export class WorkingIndicator implements Component {
  private frame = 0;
  private started = 0;
  private chars = 0;
  private verb = VERBS[0]!;
  private phase: "waiting" | "thinking" | "writing" = "waiting";
  private queued: string[] = [];
  private active = false;

  constructor(private readonly theme: Theme) {}

  start(): void {
    this.active = true;
    this.started = performance.now();
    this.chars = 0;
    this.frame = 0;
    this.phase = "waiting";
    this.verb = VERBS[Math.floor(Math.random() * VERBS.length)]!;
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

  progress(kind: "text" | "thinking", chars: number): void {
    this.chars += chars;
    this.phase = kind === "thinking" ? "thinking" : "writing";
  }

  setQueued(queued: readonly string[]): void {
    this.queued = [...queued];
  }

  render(width: number): string[] {
    if (!this.active) return [];
    const t = this.theme;
    const label = `${this.verb}…`;
    const sweep = (this.frame % (label.length + 8)) - 4;
    const elapsed = formatDuration(Math.round((performance.now() - this.started) / 100) * 100);
    const tokens = this.chars > 0 ? ` · ↓ ${formatTokens(Math.round(this.chars / 4))} tokens` : "";
    const phase = this.phase === "thinking" ? " · thinking" : "";
    const line = `${t.fg("accent", SPINNER[this.frame % SPINNER.length]!)} ${t.shimmer(label, sweep)} ${t.fg("faint", `(${elapsed}${tokens}${phase} · esc to interrupt)`)}`;
    const out = ["", truncateToWidth(line, width)];
    for (const q of this.queued) out.push(truncateToWidth(`  ${t.fg("faint", "↳ queued:")} ${t.fg("muted", q.replace(/\s+/g, " "))}`, width));
    return out;
  }

  invalidate(): void {}
}

export interface StatusInfo {
  model: string;
  effort?: string;
  contextTokens: number;
  contextWindow: number;
  cacheHitRate: number;
  cost: number;
  session: string;
}

/** The bottom line: model and effort on the left; context, cache and cost on the right. */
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
    const left = `${t.fg("accent", "◆")} ${t.fg("text", modelLabel(i.model))}${i.effort ? t.fg("faint", ` · ${i.effort}`) : ""}`;

    const ratio = i.contextWindow > 0 ? Math.min(i.contextTokens / i.contextWindow, 1) : 0;
    const cells = 10;
    const filled = Math.round(ratio * cells);
    const meterColor = ratio > 0.8 ? "error" : ratio > 0.5 ? "warning" : "success";
    const meter = t.fg(meterColor, "▰".repeat(filled)) + t.fg("faint", "▱".repeat(cells - filled));
    const ctx = `${t.fg("faint", "ctx")} ${meter} ${t.fg("muted", `${formatPercent(ratio)} of ${formatTokens(i.contextWindow)}`)}`;
    const cache = `${t.fg("faint", "cache")} ${t.fg("muted", formatPercent(i.cacheHitRate))}`;
    const cost = t.fg("muted", formatCost(i.cost));
    const sep = t.fg("faint", "  ");

    const full = [ctx, cache, cost, t.fg("faint", i.session)].join(sep);
    const compact = [ctx, cost].join(sep);
    for (const right of [full, compact, cost]) {
      const gap = width - visibleWidth(left) - visibleWidth(right) - 1;
      if (gap >= 2) return [`${left}${" ".repeat(gap)}${right}`];
    }
    return [left];
  }
}
