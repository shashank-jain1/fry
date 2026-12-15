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
