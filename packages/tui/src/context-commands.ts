import type { Session } from "@fry/core";
import type { NoticeLevel } from "./components.js";
import { formatCost, formatDuration, formatPercent, formatTokens, relativeTime } from "./format.js";
import type { Theme } from "./theme.js";

/** Slash commands for the context engine, checkpoints and budgets (Phase 2). */
export const CONTEXT_COMMANDS = [
  { name: "context", description: "What fills the context window" },
  { name: "compact", description: "Summarise older messages now, or /compact <what to keep>", argumentHint: "<focus>" },
  { name: "handoff", description: "Continue in a fresh session with a brief of this one" },
  { name: "back", description: "Return to the session this one was handed off from" },
  { name: "undo", description: "Undo the last turn: its file changes and its messages" },
  { name: "redo", description: "Bring back what /undo or /rewind removed" },
  { name: "rewind", description: "List turns, or /rewind <n> [files|chat|both]", argumentHint: "<n> [files|chat|both]" },
  { name: "cache", description: "Why the last request did or did not hit the prompt cache" },
  { name: "stats", description: "Per-step timing, cache and cost" },
  { name: "budget", description: "Show or set the budget: /budget $2, /budget 500k, /budget off", argumentHint: "<limit>" },
];

export interface CommandOutput {
  level: NoticeLevel;
  text: string;
}

const NAMES = new Set(CONTEXT_COMMANDS.map((c) => c.name));
const BUSY: CommandOutput = { level: "warning", text: "Wait for the current reply, or press esc first." };

/**
 * Run a Phase 2 command. Returns undefined when `name` is not one of them, or when the
 * session reports the outcome itself (as a logged notice).
 */
export async function runContextCommand(session: Session, name: string, arg: string, theme: Theme): Promise<CommandOutput | undefined> {
  if (!NAMES.has(name)) return undefined;
  switch (name) {
    case "context":
      return { level: "info", text: contextText(session, theme) };
    case "compact": {
      if (session.busy) return BUSY;
      await session.compact({ trigger: "manual", ...(arg ? { focus: arg } : {}) });
      return undefined;
    }
    case "handoff": {
      if (session.busy) return BUSY;
      await session.handoff("manual");
      return undefined;
    }
    case "back": {
      if (session.busy) return BUSY;
      return session.undoHandoff() ? undefined : { level: "warning", text: "This session was not handed off from another." };
    }
    case "undo":
      await session.undo();
      return undefined;
    case "redo":
      await session.redo();
      return undefined;
    case "rewind":
      return rewind(session, arg, theme);
    case "cache": {
      const r = session.cacheReport();
      const numbers = r.cacheRead !== undefined && r.expected !== undefined ? ` (${formatTokens(r.cacheRead)} of about ${formatTokens(r.expected)} cached)` : "";
      return { level: r.status === "miss" ? "warning" : "info", text: `${r.reason}${numbers}` };
    }
    case "stats":
      return { level: "info", text: statsText(session, theme) };
    case "budget":
      return budget(session, arg);
  }
  return undefined;
}

function bar(share: number, width: number, theme: Theme): string {
  const filled = Math.round(Math.min(Math.max(share, 0), 1) * width);
  return theme.fg("accent", "█".repeat(filled)) + theme.fg("muted", "░".repeat(width - filled));
}

function contextText(session: Session, theme: Theme): string {
  const r = session.contextReport();
  const share = r.size / r.usable;
  const row = (label: string, n: number) => `  ${label.padEnd(16)} ${formatTokens(n).padStart(7)}  ${theme.fg("muted", formatPercent(n / r.usable))}`;
  const s = r.settings;
  return [
    `${bar(share, 30, theme)} ${formatTokens(r.size)} of ${formatTokens(r.usable)} (${formatPercent(share)})`,
    row("System prompt", r.system),
    row("Tools", r.tools),
    row("Your messages", r.conversation.user),
    row("Replies", r.conversation.assistant),
    row("Tool output", r.conversation.tool),
    row("Free", r.free),
    "",
    theme.fg(
      "muted",
      `Clears old tool output at ${formatPercent(s.pruneAt)}, compacts at ${formatPercent(s.compactAt)}, hands off after ${s.handoffAfter} compactions. ` +
        `${r.compactions} compaction(s) and ${r.prunedResults} cleared result(s) so far.`,
    ),
  ].join("\n");
}

async function rewind(session: Session, arg: string, theme: Theme): Promise<CommandOutput | undefined> {
  const points = session.rewindPoints();
  if (points.length === 0) return { level: "info", text: "No turns to rewind to." };
  if (!arg) {
    const shown = points.slice(-15);
    const first = points.length - shown.length + 1;
    const rows = shown.map((p, i) => {
      const text = p.text.replace(/\s+/g, " ");
      return `  ${theme.fg("accent", String(first + i).padStart(3))}  ${theme.fg("muted", relativeTime(p.ts).padEnd(9))} ${text.length > 70 ? `${text.slice(0, 69)}…` : text}`;
    });
    const hint = theme.fg("muted", "/rewind <n> goes back to just before that message, files and chat. Add `files` or `chat` for only one.");
    return { level: "info", text: [...rows, "", hint].join("\n") };
  }
  const [n, which = "both"] = arg.split(/\s+/);
  const index = Number(n);
  const point = Number.isInteger(index) ? points[index - 1] : undefined;
  if (!point) return { level: "warning", text: `Pick a number from 1 to ${points.length}. /rewind lists them.` };
  if (!["files", "chat", "both"].includes(which)) return { level: "warning", text: "Say files, chat or both." };
  if (session.busy) return BUSY;
  await session.rewind(point.seq, { files: which !== "chat", conversation: which !== "files" });
  return undefined;
}

function statsText(session: Session, theme: Theme): string {
  const steps = session.stepStats().slice(-20);
  if (steps.length === 0) return "No model calls yet.";
  const header = theme.fg(
    "muted",
    ["step".padStart(4), "prompt".padStart(7), "cache".padStart(5), "out".padStart(6), "first".padStart(6), "total".padStart(6), "cost".padStart(7), "tools"].join("  "),
  );
  const rows = steps.map((s) => {
    const tools = s.tools.map((t) => `${t.isError ? theme.fg("error", t.name) : t.name} ${formatDuration(t.durationMs)}`).join(", ");
    return [
      String(s.step).padStart(4),
      formatTokens(s.prompt).padStart(7),
      formatPercent(s.cacheShare).padStart(5),
      formatTokens(s.output).padStart(6),
      (s.firstTokenMs !== undefined ? formatDuration(s.firstTokenMs) : "–").padStart(6),
      formatDuration(s.durationMs).padStart(6),
      formatCost(s.cost).padStart(7),
      tools ? theme.fg("muted", tools) : "",
    ].join("  ");
  });
  return [header, ...rows].join("\n");
}

function budget(session: Session, arg: string): CommandOutput {
  if (!arg) {
    const b = session.budget;
    const t = session.stats().total;
    const parts = [
      b?.usd !== undefined ? `$${b.usd}` : undefined,
      b?.tokens !== undefined ? `${formatTokens(b.tokens)} tokens` : undefined,
      b?.steps !== undefined ? `${b.steps} steps` : undefined,
    ].filter(Boolean);
    const spent = `Spent so far: ${formatCost(t.cost)}, ${formatTokens(t.input + t.output + t.cacheRead + t.cacheWrite)} tokens.`;
    return { level: "info", text: `${parts.length > 0 ? `Budget: ${parts.join(", ")}.` : "No budget set."} ${spent}` };
  }
  if (arg === "off") {
    session.setBudget(undefined);
    return { level: "success", text: "Budget removed." };
  }
  const usd = /^\$(\d+(?:\.\d+)?)$/.exec(arg);
  const tokens = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(arg);
  if (usd) session.setBudget({ ...session.budget, usd: Number(usd[1]) });
  else if (tokens) {
    const unit = tokens[2]?.toLowerCase();
    const scale = unit === "m" ? 1e6 : unit === "k" ? 1e3 : 1;
    session.setBudget({ ...session.budget, tokens: Math.round(Number(tokens[1]) * scale) });
  } else return { level: "warning", text: "Give a dollar amount like $2, or tokens like 500k." };
  return { level: "success", text: `Budget set to ${arg}.` };
}
