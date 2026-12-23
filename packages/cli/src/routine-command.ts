import { join } from "node:path";
import type { Session } from "@fry/core";
import { type LiveController, type LiveStep, makeRoutine, type RoutineResult, Routines, routineText, runRoutine } from "@fry/live";
import { runsCommands } from "./assistant/policy.js";

/** The user's routines, as files in their settings folder (Phase 15 §7). */
export const routinesIn = (paths: { config: string; data: string }): Routines => new Routines(join(paths.config, "routines"), join(paths.data, "live", "routines-ok.json"));

/** Typing in a terminal runs what is typed: a routine asks about it like about any command. */
export const riskyApp = (app: string, steps: readonly LiveStep[]): string | undefined => (runsCommands({ app, actions: steps as unknown[] }) ? "it types where commands are run" : undefined);

const USAGE = "Usage: /routine (list) | <name> [key=value …] | save <name> [when I say …] | show <name> | ok <name> | remove <name>";

/** `fry routine …` and the parts of /routine that need no live control. Undefined for what does. */
export async function routineFiles(routines: Routines, arg: string, confirm?: (question: string, text: string) => Promise<boolean>): Promise<{ level: "info" | "success" | "warning"; text: string } | undefined> {
  const [sub = "", name = "", ...more] = arg.trim().split(/\s+/);
  if (!sub || sub === "list") {
    const all = routines.list();
    if (all.length === 0) return { level: "info", text: `No routines yet. After Fry did something on the screen, /routine save <name> keeps how. They are files in ${routines.dir}.` };
    return { level: "info", text: all.map((r) => `${r.name}${r.problem ? ` — cannot be read: ${r.problem}` : `${r.routine!.needs.length > 0 ? ` ${r.routine!.needs.map((n) => `${n}=…`).join(" ")}` : ""} — ${r.routine!.steps.length} steps${r.routine!.say.length > 0 ? `, say "${r.routine!.say[0]}"` : ""}${r.approved ? "" : ` — new or changed: read it with /routine ok ${r.name}`}`}`).join("\n") };
  }
  if (!["show", "ok", "remove"].includes(sub)) return undefined;
  if (!name || more.length > 0) return { level: "info", text: USAGE };
  const known = routines.get(name);
  if (!known) return { level: "warning", text: `There is no routine "${name}".` };
  if (sub === "remove") {
    routines.remove(name);
    return { level: "info", text: `Removed ${known.name}.` };
  }
  if (!known.routine) return { level: "warning", text: `${known.file} cannot be read: ${known.problem}` };
  const words = routineText(known.routine);
  if (sub === "show") return { level: "info", text: `${words}\n${known.file}${known.approved ? "" : `\nNot allowed yet: /routine ok ${known.name}`}` };
  if (known.approved) return { level: "info", text: `${known.name} is allowed already.` };
  if (!confirm) return { level: "info", text: `${words}\nTo allow it, run this where Fry can ask you: fry routine ok ${known.name}` };
  if (!(await confirm(`Let Fry do ${known.name} when you ask for it?`, words))) return { level: "info", text: "Not allowed. Nothing changed." };
  return routines.approve(known.name, known.routine) ? { level: "success", text: `Allowed. If the file changes, Fry asks again.` } : { level: "warning", text: "The file changed while you read it. Look again." };
}

/** Whether the user says yes, asked on the session's own card. */
export async function askYes(session: Session, question: string, signal: AbortSignal, about: { from?: string; plan?: string } = {}): Promise<boolean> {
  const answer = await session.question({ questions: [{ question, options: [{ label: "Yes" }, { label: "No" }] }], ...about }, signal);
  return answer?.[0]?.choices?.[0] === 0;
}

/** "weekly to=Mia text=See you there": the name, and what it needs. */
export function routineCall(arg: string): { name: string; values: Record<string, string> } {
  const [name = "", ...rest] = arg.trim().split(/\s+/);
  const values: Record<string, string> = {};
  let key: string | undefined;
  for (const word of rest) {
    const m = /^([a-z]\w*)=(.*)$/i.exec(word);
    if (m) values[(key = m[1]!)] = m[2]!;
    else if (key) values[key] = `${values[key]} ${word}`.trim();
  }
  return { name, values };
}

/** Keep what was just done. `arg`: "<name> [when I say <words>]". */
export function saveRoutine(routines: Routines, controller: LiveController, arg: string): string {
  const m = /^(\S+)(?:\s+(?:when i say|say)\s+(.+))?$/i.exec(arg.trim());
  if (!m) throw new Error("Usage: /routine save <name> [when I say <words>]");
  const routine = makeRoutine({ name: m[1]!, ...(m[2] ? { say: [m[2].replace(/^["“]|["”]$/g, "")] } : {}) }, controller.doneSteps);
  const file = routines.save(routine);
  return `${routineText(routine)}\nSaved as ${file}. You can change it there: write {to} where something changes each time, and needs: [to].`;
}

/** Do one the user asked for. */
export async function doRoutine(routines: Routines, controller: LiveController, arg: string, ask: (why: string) => Promise<boolean>, signal: AbortSignal): Promise<RoutineResult> {
  const { name, values } = routineCall(arg);
  const known = routines.get(name);
  if (!known) throw new Error(`There is no routine "${name}". ${USAGE}`);
  if (!known.routine) throw new Error(`${known.file} cannot be read: ${known.problem}`);
  if (!known.approved) throw new Error(`${known.name} is new or was changed. Read it first: /routine ok ${known.name}`);
  return runRoutine(controller, known.routine, values, { ask, signal, risky: riskyApp });
}
