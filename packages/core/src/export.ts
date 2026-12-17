import type { LoggedEvent } from "./events.js";
import type { SessionRow } from "./log.js";

/**
 * Session export: a readable Markdown transcript, or the raw events as JSON Lines.
 * Both come straight from the log, so an export shows exactly what the model saw.
 */

export interface ExportOptions {
  /** Include thinking blocks (off by default; they can be long). */
  thinking?: boolean;
  /** Longest tool output kept in Markdown, in characters. */
  maxToolChars?: number;
}

export function exportJsonl(events: readonly LoggedEvent[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n") + (events.length > 0 ? "\n" : "");
}

export function exportMarkdown(row: Pick<SessionRow, "id" | "title" | "cwd" | "model" | "createdAt">, events: readonly LoggedEvent[], opts: ExportOptions = {}): string {
  const maxTool = opts.maxToolChars ?? 4_000;
  const out: string[] = [`# ${row.title ?? "Untitled session"}`, ""];
  out.push(`- Session: \`${row.id}\``, `- Folder: \`${row.cwd}\``, `- Model: ${row.model}`, `- Started: ${new Date(row.createdAt).toISOString()}`, "");
  let cost = 0;
  for (const e of events) {
    switch (e.type) {
      case "user.message": {
        const { text, files } = splitBlocks(e.text);
        out.push("## User", "", text, "");
        for (const f of files) out.push(`*Attached: ${f}*`, "");
        break;
      }
      case "assistant.message": {
        cost += e.usage.cost;
        const body: string[] = [];
        for (const p of e.parts) {
          if (p.type === "text" && p.text.trim()) body.push(p.text.trim());
          else if (p.type === "thinking" && opts.thinking && p.text.trim()) body.push(quote(`Thinking: ${p.text.trim()}`));
          else if (p.type === "toolCall") body.push(`**Tool call** \`${p.name}\`\n\n${fence(JSON.stringify(p.args, null, 2), "json")}`);
        }
        if (e.error) body.push(`*Error: ${e.error}*`);
        if (body.length > 0) out.push(`## Assistant (${e.model})`, "", body.join("\n\n"), "");
        break;
      }
      case "tool.result": {
        const content = e.content.length > maxTool ? `${e.content.slice(0, maxTool)}\n… [${e.content.length - maxTool} more characters]` : e.content;
        out.push(`**Result** \`${e.name}\`${e.isError ? " (error)" : ""}`, "", fence(content), "");
        break;
      }
      case "user.shell":
        out.push(`**Shell** \`${e.command}\`${e.exitCode ? ` (exit ${e.exitCode})` : ""}`, "", fence(e.output), "");
        break;
      case "notice":
        out.push(`> **${e.level}:** ${e.text}`, "");
        break;
      case "model.changed":
        out.push(`*Model changed to ${e.model}.*`, "");
        break;
      case "mode.changed":
        out.push(`*Permission mode changed to ${e.mode}.*`, "");
        break;
      case "hook.message":
        out.push(`> **hook (${e.event}):** ${e.text}`, "");
        break;
      default:
        if (e.type === "context.compacted") out.push("*The conversation was compacted here.*", "");
        break;
    }
  }
  if (cost > 0) out.push("---", "", `Total cost: $${cost.toFixed(4)}`, "");
  return out.join("\n");
}

/** Separate the typed text from attached files and hook context, which the transcript summarises. */
function splitBlocks(text: string): { text: string; files: string[] } {
  const files: string[] = [];
  const cleaned = text
    .replace(/\n*<file path="([^"]+)">[\s\S]*?<\/file>/g, (_m, path: string) => {
      files.push(path);
      return "";
    })
    .replace(/\n*<hook-context>[\s\S]*?<\/hook-context>/g, "")
    .trim();
  return { text: cleaned || "(empty)", files };
}

function fence(text: string, lang = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${lang}\n${text.replace(/\n$/, "")}\n${ticks}`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

// ── trajectories (Phase 6 §3.3) ─────────────────────────────────

export interface TrajectoryToolResult {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  content: string;
  isError: boolean;
  durationMs: number;
}

export interface TrajectoryStep {
  index: number;
  /** The user message this step answers, on the first step after it. */
  user?: string;
  assistant: { text: string; thinking?: string; toolCalls: { id: string; name: string; args: Record<string, unknown> }[]; stopReason: string };
  /** The reply's parts exactly as logged, for replay. */
  parts: import("./provider.js").Part[];
  toolResults: TrajectoryToolResult[];
  usage: import("./provider.js").Usage;
  model: string;
  durationMs: number;
}

export interface Trajectory {
  schema: "fry.trajectory/1";
  session: { id: string; title?: string; cwd: string; model: string; createdAt: string };
  /** The checkpoint taken before the first step, when there is one: replay starts from it. */
  startCheckpoint?: string;
  steps: TrajectoryStep[];
  totals: { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; cost: number; steps: number; toolCalls: number };
}

/** A session as steps: each model reply with the tool results it led to. */
export function exportTrajectory(row: Pick<SessionRow, "id" | "title" | "cwd" | "model" | "createdAt">, events: readonly LoggedEvent[]): Trajectory {
  const steps: TrajectoryStep[] = [];
  const results = new Map<string, Extract<LoggedEvent, { type: "tool.result" }>>();
  for (const e of events) if (e.type === "tool.result") results.set(e.callId, e);
  let pendingUser: string | undefined;
  let startCheckpoint: string | undefined;
  const totals = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0, steps: 0, toolCalls: 0 };
  for (const e of events) {
    if (e.type === "checkpoint.created" && steps.length === 0 && startCheckpoint === undefined) startCheckpoint = e.id;
    if (e.type === "user.message") pendingUser = e.text;
    if (e.type !== "assistant.message") continue;
    const calls = e.parts.flatMap((p) => (p.type === "toolCall" ? [{ id: p.id, name: p.name, args: p.args }] : []));
    const text = e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
    const thinking = e.parts.flatMap((p) => (p.type === "thinking" ? [p.text] : [])).join("");
    steps.push({
      index: steps.length + 1,
      ...(pendingUser !== undefined ? { user: pendingUser } : {}),
      assistant: { text, ...(thinking ? { thinking } : {}), toolCalls: calls, stopReason: e.stopReason },
      parts: e.parts,
      toolResults: calls.flatMap((c) => {
        const r = results.get(c.id);
        return r ? [{ callId: c.id, name: c.name, args: c.args, content: r.content, isError: r.isError, durationMs: r.durationMs }] : [];
      }),
      usage: e.usage,
      model: e.model,
      durationMs: e.durationMs,
    });
    pendingUser = undefined;
    totals.tokens.input += e.usage.input;
    totals.tokens.output += e.usage.output;
    totals.tokens.cacheRead += e.usage.cacheRead;
    totals.tokens.cacheWrite += e.usage.cacheWrite;
    totals.cost += e.usage.cost;
    totals.steps++;
    totals.toolCalls += calls.length;
  }
  return {
    schema: "fry.trajectory/1",
    session: { id: row.id, ...(row.title ? { title: row.title } : {}), cwd: row.cwd, model: row.model, createdAt: new Date(row.createdAt).toISOString() },
    ...(startCheckpoint ? { startCheckpoint } : {}),
    steps,
    totals,
  };
}
