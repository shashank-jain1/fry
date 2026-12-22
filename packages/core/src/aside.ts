import type { ConversationMessage } from "./provider.js";
import type { Session } from "./session.js";

/** What the model is asked for `/btw` (Phase 11 §7). */
export function asideText(question: string): string {
  return `<side-question>The user asks this on the side. Answer it now, briefly, from what you already know in this conversation. Use no tools: none will run. The work goes on separately, so do not continue it here. If you cannot know the answer without looking, say so.</side-question>\n\n${question}`;
}

/** A conversation cut in the middle of a step, made whole: calls that still run get a result that says so. */
export function withUnfinishedCalls(messages: ConversationMessage[]): ConversationMessage[] {
  const answered = new Set(messages.flatMap((m) => (m.role === "tool" ? [m.callId] : [])));
  const out: ConversationMessage[] = [];
  let missing: ConversationMessage[] = [];
  for (const m of messages) {
    // Results follow their calls, so the stand-ins go after the last real one.
    if (m.role !== "tool") out.push(...missing.splice(0));
    out.push(m);
    if (m.role !== "assistant") continue;
    missing = m.parts.flatMap((p): ConversationMessage[] => (p.type === "toolCall" && !answered.has(p.id) ? [{ role: "tool", callId: p.id, name: p.name, content: "(still running)", isError: false }] : []));
  }
  return [...out, ...missing];
}

function span(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
}

function clip(text: string, n = 100): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
}

/** What a session is doing, in a few lines. Asks no model (Phase 11 §7). */
export function workText(session: Session, now = Date.now()): string {
  const w = session.work;
  const approvals = session.pendingApprovals.length;
  let head = "Working.";
  if (!session.busy) head = "Nothing is running.";
  else if (session.pendingQuestions.length > 0) head = "Waiting for your answer.";
  else if (approvals > 0) head = `Waiting for your approval${approvals > 1 ? ` (${approvals})` : ""}.`;
  else if (w.paused) head = "Paused.";
  const lines = [session.busy && w.since !== undefined ? `${head} ${span(now - w.since)} so far${w.step > 0 ? `, step ${w.step}` : ""}.` : head];
  for (const c of w.calls) lines.push(`Now: ${clip(c.title)} (${span(now - c.since)})`);
  const todos = session.todos;
  if (todos.length > 0) {
    const current = todos.find((t) => t.status === "in_progress");
    lines.push(`Tasks: ${todos.filter((t) => t.status === "completed").length} of ${todos.length} done${current ? `. On: ${clip(current.content)}` : ""}`);
  }
  for (const j of w.jobs) lines.push(`Background ${j.id}: ${clip(j.command)}`);
  for (const a of session.assumptions) lines.push(`Assumed: ${clip(a.assumed)}`);
  for (const m of session.waiting) lines.push(`Your message waits: ${clip(m.text)}`);
  const { cost } = session.stats().total;
  lines.push(session.busy ? `Cost: $${Math.max(0, cost - w.costBefore).toFixed(4)} this turn, $${cost.toFixed(4)} in all` : `Cost: $${cost.toFixed(4)}`);
  return lines.join("\n");
}
