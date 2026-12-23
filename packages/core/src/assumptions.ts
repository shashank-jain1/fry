import { visibleEvents } from "./context/view.js";
import type { LoggedEvent } from "./events.js";
import type { Session } from "./session.js";
import { changedPaths } from "./tools/edit.js";
import { displayPath } from "./tools/files.js";

/**
 * What Fry assumed instead of asking, and what came after each (Phase 16 §1 A). Read from the log, so
 * the list is there after a restart, too. What followed an assumption is not proof that it came from
 * it: the model goes through it and says which parts did.
 */
export interface StandingAssumption extends Since {
  seq: number;
  assumed: string;
  question: string;
  options: string[];
}

interface Since {
  /** Files changed after it, with how often. */
  files: Map<string, number>;
  /** Commands run after it that did not fail, the newest last. */
  commands: string[];
  /** What was assumed after it, perhaps because of it. */
  later: string[];
}

const REJECTED = /^About your assumption "([\s\S]*?)" \(([\s\S]*?)\): /;

/** What was done after a place in the log. */
export function sinceThen(events: readonly LoggedEvent[], seq: number, cwd: string): Since {
  const files = new Map<string, number>();
  const commands: string[] = [];
  const add = (p: string) => files.set(p, (files.get(p) ?? 0) + 1);
  const asked = new Map<string, string>();
  for (const e of events) {
    if (e.type === "assistant.message") for (const p of e.parts) if (p.type === "toolCall" && p.name === "bash" && typeof p.args.command === "string") asked.set(p.id, p.args.command);
    if (e.seq <= seq) continue;
    if (e.type === "tool.result" && !e.isError) {
      if (e.name === "edit" || e.name === "write") changedPaths(e.details).forEach(add);
      else if (e.name === "bash" && asked.has(e.callId)) commands.push(asked.get(e.callId)!.replace(/\s+/g, " ").slice(0, 120));
    }
    if (e.type === "agent.tool") for (const c of e.content ?? []) if (c.type === "diff") add(displayPath(cwd, c.path));
  }
  return { files, commands: commands.slice(-8), later: [] };
}

export function standingAssumptions(all: readonly LoggedEvent[], cwd: string): StandingAssumption[] {
  const events = visibleEvents(all);
  let made: Pick<StandingAssumption, "seq" | "assumed" | "question" | "options">[] = [];
  for (const e of events) {
    if (e.type === "tool.result" && e.name === "ask_user") {
      const d = e.details as { assumed?: unknown; question?: unknown; options?: unknown } | undefined;
      if (typeof d?.assumed === "string") made.push({ seq: e.seq, assumed: d.assumed, question: String(d.question ?? ""), options: Array.isArray(d.options) ? d.options.map(String) : [] });
    } else if (e.type === "user.message") {
      const [, assumed, question] = REJECTED.exec(e.text) ?? [];
      if (assumed !== undefined) made = made.filter((a) => a.assumed !== assumed || a.question !== question);
    }
  }
  return made.map((a, i) => ({ ...a, ...sinceThen(events, a.seq, cwd), later: made.slice(i + 1).map((b) => b.assumed) }));
}

/** What the model is told to go through. */
export function reworkText(s: Since): string {
  if (s.files.size === 0 && s.commands.length === 0) return "No files were changed since you assumed it.";
  return [
    ...(s.files.size > 0 ? [`Files changed since you assumed it: ${[...s.files].map(([f, n]) => (n > 1 ? `${f} (${n} times)` : f)).join(", ")}.`] : ["No files were changed since you assumed it."]),
    ...(s.commands.length > 0 ? [`Commands run since: ${s.commands.map((c) => `\`${c}\``).join("; ")}.`] : []),
    ...(s.later.length > 0 ? [`Assumed after it, perhaps because of it: ${s.later.map((a) => `"${a}"`).join("; ")}.`] : []),
    "Go through all of these. Correct what depends on it, leave what does not as it is, and check the result again. Then say in one line each what you reworked and what still stands.",
  ].join("\n");
}

/** /change: without words the list, with a number one of them, else the newest. Returns what to say; undefined when Fry is at work on it. */
export function changeCommand(session: Session, arg: string): string | undefined {
  const all = session.standing;
  // One that is being made in this very step is not in the log yet.
  const newest = session.assumptions.at(-1);
  const fresh = newest && !all.some((a) => a.assumed === newest.assumed && a.question === newest.question) ? newest : undefined;
  if (all.length === 0 && !fresh) return "Fry has assumed nothing that you could change. Just say what you want.";
  const m = /^#?(\d{1,2})(?:[.:)]?\s+([\s\S]+))?$/.exec(arg.trim());
  const one = m && Number(m[1]) >= 1 && Number(m[1]) <= all.length ? all[Number(m[1]) - 1] : undefined;
  if (one && !m![2]) return `${one.assumed}\n${one.question}${one.options.length > 0 ? ` (${one.options.join(", ")})` : ""}\n${followed(one)}\nTo change it: /change ${m![1]} <what you want instead>`;
  if (!arg.trim()) {
    if (all.length === 0) return `Fry assumes: ${fresh!.assumed}. To change it: /change <what you want instead>`;
    return `What Fry assumed:\n${all.map((a, i) => `${i + 1}. ${a.assumed}\n   ${followed(a)}`).join("\n")}\nTo change one: /change ${all.length > 1 ? "<number> " : ""}<what you want instead>. Fry then reworks what followed from it.`;
  }
  if (one) void session.objectTo(one, m![2]!);
  else if (fresh) session.object(fresh.id, arg);
  else void session.objectTo(all.at(-1)!, arg);
  return undefined;
}

const followed = (a: StandingAssumption) => (a.files.size > 0 ? `Changed since: ${[...a.files.keys()].slice(0, 6).join(", ")}${a.files.size > 6 ? ` and ${a.files.size - 6} more` : ""}` : a.commands.length > 0 ? `No files changed since; ${a.commands.length} command${a.commands.length === 1 ? "" : "s"} run` : "Nothing was done since");
