import type { LoggedEvent } from "./events.js";
import { renderHelperEnd } from "./helpers/text.js";
import { renderInstructions } from "./instructions.js";
import { addUsage, type ConversationMessage, promptTokens, type Usage, ZERO_USAGE } from "./provider.js";

/** Render an environment snapshot as the user-role note the model sees. */
export function renderSnapshot(values: Record<string, string>): string {
  const lines = Object.entries(values).map(([k, v]) => `${k}: ${v}`);
  return `<environment>\n${lines.join("\n")}\n</environment>`;
}

/**
 * Rebuild the model-facing conversation from the log. Runs before every model call, so
 * what is sent is always exactly what was recorded.
 *
 * - Environment snapshots ride on the next user message instead of the system prompt,
 *   so a changed date or directory never invalidates the cached prefix.
 * - Failed responses with no content are dropped, and the user turns around them merged.
 */
export function projectConversation(events: readonly LoggedEvent[], cwd = ""): ConversationMessage[] {
  const out: ConversationMessage[] = [];
  // Notes that ride on the next user message, in the order they were recorded.
  let notes: string[] = [];

  for (const event of events) {
    switch (event.type) {
      case "context.snapshot":
        notes = notes.filter((n) => !n.startsWith("<environment>"));
        notes.push(renderSnapshot(event.values));
        break;
      case "context.instructions":
        if (event.files.length === 0) break;
        // A mid-session change is appended as an update; the original stays where it was.
        if (event.update) notes.push(renderInstructions(event.files, cwd, true));
        else notes.unshift(renderInstructions(event.files, cwd));
        break;
      case "job.finished":
        notes.push(renderJob(event.jobId, event.command, event.exitCode, event.tail));
        break;
      case "helper.ended":
        if (!event.waited) notes.push(renderHelperEnd(event.id, event.agent, event.end));
        break;
      case "helper.note":
        notes.push(`<helper-note id="${event.id}">\n${event.text}\n</helper-note>`);
        break;
      case "news.given": {
        if (notes.length === 0) break;
        const text = notes.join("\n\n");
        notes = [];
        const last = out.at(-1);
        if (last?.role === "user") last.text = `${last.text}\n\n${text}`;
        else out.push({ role: "user", text });
        break;
      }
      case "user.shell":
        notes.push(renderShell(event.command, event.output, event.exitCode));
        break;
      case "workflow.result":
        notes.push(renderWorkflowResult(event.name, event.runId, event.status, event.output, event.error));
        break;
      case "user.message": {
        const said = event.steer ? steerText(event.text) : event.text;
        const text = notes.length > 0 ? `${notes.join("\n\n")}\n\n${said}` : said;
        notes = [];
        const last = out.at(-1);
        if (last?.role === "user") last.text = `${last.text}\n\n${text}`;
        else out.push({ role: "user", text });
        break;
      }
      case "check.report":
      case "work.returned": {
        const said = `<fry-check>\n${event.text}\n</fry-check>`;
        const last = out.at(-1);
        if (last?.role === "user") last.text = `${last.text}\n\n${said}`;
        else out.push({ role: "user", text: said });
        break;
      }
      case "assistant.message": {
        const parts = event.parts.filter((p) => p.type === "toolCall" || p.text.length > 0 || (p.type === "thinking" && p.redacted));
        if (parts.length === 0) break;
        out.push({ role: "assistant", parts, ...(event.native ? { native: event.native } : {}) });
        break;
      }
      case "tool.result":
        out.push({ role: "tool", callId: event.callId, name: event.name, content: event.content, isError: event.isError });
        break;
      default:
        break;
    }
  }
  return out;
}

/** What jobs and helpers reported that the model has not been given yet. */
export function unsaidNews(events: readonly LoggedEvent[]): string {
  const from = events.findLastIndex((e) => e.type === "user.message" || e.type === "news.given");
  const news = events.slice(from + 1).filter((e) => e.type === "job.finished" || e.type === "helper.ended" || e.type === "helper.note");
  const [message] = news.length > 0 ? projectConversation([...news, { ...news[0]!, type: "news.given" }]) : [];
  return message?.role === "user" ? message.text : "";
}

/** A message that arrives in the middle of a turn: without the note, models tend to drop what they were doing. */
export function steerText(text: string): string {
  return `<sent-while-working>The user sent this while you were working. Take it into account now, then carry on with the task unless it changes or stops it.</sent-while-working>\n\n${text}`;
}

function renderWorkflowResult(name: string, runId: string, status: string, output: string, error?: string): string {
  const why = error ? `\nError: ${error}` : "";
  return `<workflow-result name="${name}" run="${runId}" status="${status}">\nThe user ran this workflow; its result:${why}\n${output}\n</workflow-result>`;
}

function renderShell(command: string, output: string, exitCode: number | null): string {
  const status = exitCode === 0 ? "" : `\n[exit code ${exitCode ?? "unknown"}]`;
  return `<user-shell-command>\nThe user ran this command themselves:\n$ ${command}\n${output}${status}\n</user-shell-command>`;
}

function renderJob(id: string, command: string, exitCode: number | null, tail: string): string {
  return `<background-job-finished id="${id}">\n$ ${command}\n${tail}\n[exit code ${exitCode ?? "unknown"}]\n</background-job-finished>`;
}

export interface SessionStats {
  turns: number;
  total: Usage;
  /** Tokens in the context after the last response: its prompt plus its output. */
  contextTokens: number;
  /** Share of all prompt tokens served from cache, 0..1. */
  cacheHitRate: number;
  model?: string;
}

export function sessionStats(events: readonly LoggedEvent[]): SessionStats {
  let total = ZERO_USAGE;
  let turns = 0;
  let contextTokens = 0;
  let model: string | undefined;
  for (const event of events) {
    if (event.type === "session.started" || event.type === "model.changed") model = event.model;
    if (event.type === "user.message" && !event.steer) turns++;
    if (event.type === "context.compacted" || event.type === "context.handoff") total = addUsage(total, event.usage);
    if (event.type === "work.reviewed") total = addUsage(total, event.usage);
    if (event.type === "aside.answered") total = addUsage(total, event.usage);
    if (event.type === "permission.reviewed" && event.usage) total = addUsage(total, event.usage);
    if (event.type === "tool.result" && event.name === "task" && isUsage(event.details?.usage)) total = addUsage(total, event.details.usage);
    if (event.type === "helper.ended" && !event.waited) total = addUsage(total, event.usage);
    if (event.type === "agent.tool" && isUsage(event.usage)) total = addUsage(total, event.usage);
    if (event.type === "assistant.message") {
      total = addUsage(total, event.usage);
      const prompt = promptTokens(event.usage);
      if (prompt > 0) contextTokens = prompt + event.usage.output;
    }
  }
  const prompt = promptTokens(total);
  return { turns, total, contextTokens, cacheHitRate: prompt > 0 ? total.cacheRead / prompt : 0, model };
}

export function isUsage(value: unknown): value is Usage {
  return typeof value === "object" && value !== null && typeof (value as Usage).cost === "number" && typeof (value as Usage).input === "number";
}

/** The values of the most recent environment snapshot, if any. */
export function lastSnapshot(events: readonly LoggedEvent[]): Record<string, string> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "context.snapshot") return e.values;
  }
  return undefined;
}
