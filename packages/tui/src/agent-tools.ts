import { sep } from "node:path";
import { type AgentToolState, diffLines } from "@fry/core";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { shortenPath } from "./format.js";
import type { Theme } from "./theme.js";
import { alignRight, gutter, outputLines, renderDiff, SPINNER } from "./tools.js";

export type { AgentToolState };

/** A path relative to the working folder when it is inside it, else shortened. */
function displayPath(path: string): string {
  const cwd = process.cwd();
  return path.startsWith(cwd + sep) ? path.slice(cwd.length + 1) : shortenPath(path);
}

/** Short labels for ACP tool kinds, padded like Fry's own tool names. */
const KIND_LABEL: Record<string, string> = {
  read: "read",
  edit: "edit",
  delete: "del",
  move: "move",
  search: "find",
  execute: "run",
  think: "think",
  fetch: "fetch",
  other: "tool",
};

/**
 * A tool call made by an agent backend (Claude Agent, opencode, …). The agent ran it, so the
 * card shows what the agent reported: its title, status, the files it touched and any diff.
 */
export class AgentToolCardView implements Component {
  private state: AgentToolState;
  private frame = 0;
  private awaiting = false;
  private cache?: { width: number; lines: string[] };

  constructor(
    private readonly theme: Theme,
    state: AgentToolState,
    private readonly agent: string,
  ) {
    this.state = state;
  }

  get callId(): string {
    return this.state.callId;
  }

  get running(): boolean {
    return this.state.status === "pending" || this.state.status === "in_progress";
  }

  update(state: AgentToolState): void {
    this.state = { ...this.state, ...state };
    if (!this.running) this.awaiting = false;
    this.invalidate();
  }

  setAwaitingApproval(awaiting: boolean): void {
    if (awaiting === this.awaiting) return;
    this.awaiting = awaiting;
    this.invalidate();
  }

  /** The session ended while the call was still running. */
  markUnfinished(): void {
    if (!this.running) return;
    this.state = { ...this.state, status: "failed" };
    this.invalidate();
  }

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
    const s = this.state;
    const glyph = this.running
      ? t.fg("accent", SPINNER[this.frame % SPINNER.length]!)
      : s.status === "failed"
        ? t.fg("error", "✗", { bold: true })
        : t.fg("success", "✓", { bold: true });
    const name = (KIND_LABEL[s.kind] ?? s.kind).padEnd(5);
    const location = s.locations?.[0]?.path;
    // Some agents title a call with just its kind ("read"); the file it touched says more.
    const bare = !s.title || s.title.toLowerCase() === s.kind || s.title.toLowerCase() === name.trim();
    const title = bare ? (location ? displayPath(location) : s.title || "…") : s.title;
    const meta = [t.fg("faint", this.agent)];
    if (this.awaiting) meta.push(t.fg("warning", "awaiting approval"));
    const left = ` ${glyph} ${t.fg("text", name, { bold: true })} ${t.fg("text", title)}${t.fg("faint", " · ")}${meta.join(t.fg("faint", " · "))}`;
    const lines = ["", alignRight(left, "", width)];
    const g = gutter(t);
    for (const body of this.body()) lines.push(g + body);
    return lines;
  }

  private body(): string[] {
    const t = this.theme;
    const out: string[] = [];
    for (const c of this.state.content ?? []) {
      if (c.type === "diff") {
        const diff = diffLines(c.oldText ?? "", c.newText);
        if (this.state.content!.length > 1 || !this.state.title.includes(c.path)) out.push(t.fg("muted", displayPath(c.path)));
        out.push(...renderDiff(t, diff as unknown as Record<string, unknown>, 10));
      } else if (this.state.status === "failed" || this.running) {
        const lines = outputLines(c.text);
        out.push(...lines.slice(-4).map((l) => t.fg(this.state.status === "failed" ? "error" : "muted", l)));
      }
      if (out.length >= 14) break;
    }
    return out;
  }
}
