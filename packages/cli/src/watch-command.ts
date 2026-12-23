/** "Watch me" (Phase 15 §7): what the user shows Fry becomes a routine, once they have read it and said yes. */
import type { Session } from "@fry/core";
import { type FryLive, makeRoutine, type Routine, routineName, type Routines, routineText, type Shown, ShowMe } from "@fry/live";

export interface Watching {
  /** What the user calls it: "send the weekly report". */
  words: string;
  show: ShowMe;
  /** Live control was started for this alone. */
  own: boolean;
}

export async function startWatching(live: FryLive, words: string, own: boolean, done: () => void): Promise<Watching> {
  const show = new ShowMe(live.controller, live.helper);
  await show.start(done);
  return { words: words.trim(), show, own };
}

/** The app in front: where the user just said that they are done. */
export async function frontApp(live: FryLive): Promise<string | undefined> {
  return (await live.helper.apps().catch(() => [])).find((a) => a.windows.some((w) => w.active))?.name;
}

/** A name for something that changes, from the field it stood in: "Full name:" is full_name. */
export function needName(field: string, taken: readonly string[]): string {
  const base = field.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "n$1").slice(0, 24) || "text";
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}${n}`;
    if (!taken.includes(name)) return name;
  }
}

/** The routine that was shown, with what changes each time left open. */
export function shownRoutine(shown: Shown, words: string, changes: readonly number[] = []): Routine {
  const values: Record<string, string> = {};
  for (const i of changes) {
    const t = shown.texts[i];
    if (t && !Object.values(values).includes(t.text)) values[needName(t.field, Object.keys(values))] = t.text;
  }
  // What changes has to be said, too: "send the report with {to}".
  const unsaid = Object.values(values).filter((v) => !words.toLowerCase().includes(v.toLowerCase()));
  const say = words && unsaid.length > 0 ? `${words} with ${unsaid.join(" and ")}` : words;
  return makeRoutine({ name: routineName(words || "what I showed"), ...(say ? { say: [say] } : {}), values }, shown.steps);
}

const short = (t: string) => (t.length > 50 ? `${t.slice(0, 50)}…` : t);

/** Show what was seen, ask what changes and whether to keep it. Nothing is kept without a yes. */
export async function keepShown(session: Session, routines: Routines, shown: Shown, words: string, signal: AbortSignal = new AbortController().signal): Promise<{ level: "info" | "success" | "warning"; text: string }> {
  const unsure = shown.unsure.length > 0 ? `\nWhat I could not make out:\n${shown.unsure.map((u) => `- ${u}`).join("\n")}` : "";
  if (shown.steps.length === 0) return { level: "info", text: `I saw nothing that I could do again.${unsure}` };
  const first = shownRoutine(shown, words);
  const texts = [...new Map(shown.texts.map((t, i) => [t.text, { ...t, i }])).values()].filter((t) => t.text.trim().length > 1).slice(0, 8);
  const there = routines.get(first.name) !== undefined;
  const answers = await session.question(
    {
      from: "What you showed me",
      plan: `${routineText(first)}${unsure}`,
      questions: [
        ...(texts.length > 0 ? [{ question: "Which of these are different each time? None, if it is always the same.", multiple: true, options: texts.map((t) => ({ label: short(t.text), detail: t.field })) }] : []),
        { question: there ? `Keep it in place of the ${first.name} I know?` : `Keep it as ${first.name}?`, options: [{ label: "Yes" }, { label: "No" }] },
      ],
    },
    signal,
  );
  if (answers?.at(-1)?.choices?.[0] !== 0) return { level: "info", text: "Not kept." };
  const routine = shownRoutine(shown, words, texts.length > 0 ? (answers[0]?.choices ?? []).flatMap((c) => (texts[c] ? [texts[c]!.i] : [])) : []);
  const file = routines.save(routine, there);
  const how = `/routine ${routine.name}${routine.needs.map((n) => ` ${n}=…`).join("")}`;
  return { level: "success", text: `${routineText(routine)}\nKept as ${file}. ${how} does it without a model${routine.say[0] && routine.needs.every((n) => routine.say[0]!.includes(`{${n}}`)) ? `, and so does saying "${routine.say[0]}"` : ""}.${unsure ? " Add what is missing in the file." : ""}` };
}
