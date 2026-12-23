import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readYaml, writeYaml } from "@fry/core";
import { type DoneStep, type LiveController, LiveError } from "./controller.js";
import { everyStep, type Find, gateByName, type LiveStep, stepText } from "./steps.js";
import { normalizeSpeech } from "./voice.js";

/**
 * Routines (Phase 15 §7): a task that went well once, kept as a file the user can read, and done
 * again without a model. Elements are found by role and name. Risky steps are asked about each
 * time: saving a routine is no yes to what is in it.
 */
export interface Routine {
  name: string;
  /** What to say for it; "{to}" stands for something it needs. */
  say: string[];
  /** What must be told each time. */
  needs: string[];
  steps: RoutineStep[];
}

export type RoutineStep = { open: string } | ({ app: string } & LiveStep);

/** One in the folder. */
export interface KnownRoutine {
  name: string;
  file: string;
  routine?: Routine;
  /** Why it cannot be used. */
  problem?: string;
  /** The user has seen exactly this text and said yes, or Fry wrote it for them. */
  approved: boolean;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,48}$/;
const MOST = 100;
const DOES = new Set(["click", "set", "type", "key", "toggle", "select", "scroll", "read", "focus", "menu", "file", "wait_for", "each", "if", "wait", "hover", "drag"]);
const NEEDS_FIND = new Set(["click", "set", "toggle", "select", "scroll", "read", "focus", "hover", "drag"]);
const KEYS = new Set(["do", "find", "ref", "text", "keys", "on", "path", "appears", "gone", "ms", "where", "steps", "expect", "app", "to", "side"]);

export function routineName(text: string): string {
  const name = normalizeSpeech(text).normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  // Words in another script: a name that is always the same for them, and for no others.
  return name || (text.trim() ? `routine-${createHash("sha256").update(normalizeSpeech(text)).digest("hex").slice(0, 8)}` : "routine");
}

/** Read a routine; throws in words when it is not one. Nothing unknown is let through. */
export function parseRoutine(text: string): Routine {
  const raw = readYaml(text) as Record<string, unknown> | null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("It is not a routine: it needs name and steps.");
  for (const key of Object.keys(raw)) if (!["name", "say", "needs", "steps"].includes(key)) throw new Error(`Unknown field "${key}".`);
  if (typeof raw.name !== "string" || !NAME.test(raw.name)) throw new Error("name must be small letters, digits and dashes.");
  const strings = (v: unknown, what: string): string[] => {
    const list = v === undefined || v === null ? [] : typeof v === "string" ? [v] : v;
    if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || !x.trim())) throw new Error(`${what} must be a list of words.`);
    return list as string[];
  };
  const needs = strings(raw.needs, "needs");
  for (const n of needs) if (!/^[a-z]\w{0,30}$/i.test(n)) throw new Error(`"${n}" is no name for something it needs.`);
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) throw new Error("It has no steps.");
  if (raw.steps.length > MOST) throw new Error(`It has more than ${MOST} steps.`);
  const steps = raw.steps.map((s, i) => readStep(s, `Step ${i + 1}`, true));
  const used = new Set([...JSON.stringify(steps).matchAll(/\{(\w+)\}/g)].map((m) => m[1]!));
  for (const n of needs) if (!used.has(n)) throw new Error(`It needs "${n}", but no step uses {${n}}.`);
  return { name: raw.name, say: strings(raw.say, "say"), needs, steps };
}

function readFind(raw: unknown, at: string): Find {
  if (typeof raw !== "object" || raw === null) throw new Error(`${at}: an element is written as { role, name }.`);
  const f = raw as Record<string, unknown>;
  for (const [k, v] of Object.entries(f)) if (!(k === "nth" ? Number.isInteger(v) && (v as number) > 0 : ["name", "role", "window"].includes(k) && typeof v === "string")) throw new Error(`${at}: "${k}" is not right in an element.`);
  if (f.name === undefined && f.role === undefined) throw new Error(`${at}: an element needs a name or a role.`);
  return f as Find;
}

function readStep(raw: unknown, at: string, top: boolean): RoutineStep {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${at} is not a step.`);
  const s = raw as Record<string, unknown>;
  if (top && typeof s.open === "string" && Object.keys(s).length === 1) return { open: s.open };
  for (const k of Object.keys(s)) if (!KEYS.has(k)) throw new Error(`${at}: unknown field "${k}".`);
  if (top ? typeof s.app !== "string" || !s.app : s.app !== undefined) throw new Error(`${at}: ${top ? "it needs an app" : "a step within another has no app of its own"}.`);
  const does = s.do;
  if (typeof does !== "string" || !DOES.has(does)) throw new Error(`${at}: "${String(does)}" is not something a routine does.`);
  // References are only good for the session they were made in.
  if (s.ref !== undefined && (s.ref !== "row" || top)) throw new Error(`${at}: write the element as find: { role, name }.`);
  if (s.find !== undefined) readFind(s.find, at);
  if (NEEDS_FIND.has(does) && s.find === undefined && s.ref === undefined) throw new Error(`${at}: ${does} needs find.`);
  for (const k of ["text", "keys", "path", "where"]) if (s[k] !== undefined && typeof s[k] !== "string") throw new Error(`${at}: ${k} must be text.`);
  if ((does === "set" || does === "type") && s.text === undefined) throw new Error(`${at}: ${does} needs text.`);
  if (does === "key" && s.keys === undefined) throw new Error(`${at}: key needs keys.`);
  if ((does === "menu" || does === "file") && s.path === undefined) throw new Error(`${at}: ${does} needs path.`);
  if (does === "drag") readFind(s.to, `${at}, to`);
  if (does !== "drag" && (s.to !== undefined || s.side !== undefined)) throw new Error(`${at}: ${does} has no to or side.`);
  if (s.side !== undefined && s.side !== "before" && s.side !== "after") throw new Error(`${at}: side is before or after.`);
  if (s.on !== undefined && typeof s.on !== "boolean") throw new Error(`${at}: on is true or false.`);
  if (does === "toggle" && s.on === undefined) throw new Error(`${at}: toggle needs on, so that it comes to the same each time.`);
  if (s.ms !== undefined && typeof s.ms !== "number") throw new Error(`${at}: ms is a number.`);
  if (does === "wait" && s.ms === undefined) throw new Error(`${at}: wait needs ms.`);
  for (const k of ["appears", "gone"]) if (s[k] !== undefined) readFind(s[k], at);
  if (does === "wait_for" && (s.appears === undefined) === (s.gone === undefined)) throw new Error(`${at}: wait_for needs appears or gone.`);
  if (does === "if" && s.appears === undefined) throw new Error(`${at}: if needs appears.`);
  if (does === "each" || does === "if") {
    if (!Array.isArray(s.steps) || s.steps.length === 0 || s.steps.length > 20) throw new Error(`${at}: ${does} needs steps, at most 20.`);
    s.steps.forEach((x, i) => readStep(x, `${at}.${i + 1}`, false));
  } else if (s.steps !== undefined) throw new Error(`${at}: ${does} has no steps.`);
  if (does === "each" && s.find === undefined) throw new Error(`${at}: each needs find.`);
  if (s.expect !== undefined && (typeof s.expect !== "object" || s.expect === null || Object.keys(s.expect).some((k) => k !== "appears"))) throw new Error(`${at}: expect has only appears here.`);
  return s as unknown as RoutineStep;
}

export function writeRoutine(r: Routine): string {
  return writeYaml({ name: r.name, ...(r.say.length > 0 ? { say: r.say } : {}), ...(r.needs.length > 0 ? { needs: r.needs } : {}), steps: r.steps });
}

/** Every text of the steps, changed. */
function mapTexts(steps: readonly RoutineStep[], change: (text: string) => string): RoutineStep[] {
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") return key === "do" || key === "ref" || key === "role" || key === "app" ? v : change(v);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return steps.map((s) => walk(s) as RoutineStep);
}

/** Make a routine of what was just done. Throws in words when that cannot be repeated without looking. */
function leadsNowhere(s: RoutineStep): boolean {
  if ("open" in s) return false;
  return (s.do === "key" && /^esc(?:ape)?$/i.test(s.keys)) || (s.do === "click" && "find" in s && s.find?.role === "menu") || s.do === "wait";
}

export function makeRoutine(what: { name: string; say?: string[]; values?: Record<string, string> }, done: readonly DoneStep[]): Routine {
  if (done.length === 0) throw new Error("There is nothing to remember: no steps were done on the screen for the last request.");
  const other = done.find((d) => d.other);
  if (other) throw new Error(`Part of it was done with ${other.other}, which a routine cannot repeat.`);
  if (done.some((d) => !d.step && !d.opened)) throw new Error("Part of it was a click at a place in the picture, which is not sure to be right another time.");
  let steps = done.filter((d) => d.step?.do !== "read").map((d): RoutineStep => (d.opened ? { open: d.opened } : ({ app: d.app, ...d.step! } as RoutineStep)));
  // A menu opened and closed again at the end, on the way to nothing.
  while (steps.length > 1 && leadsNowhere(steps.at(-1)!)) steps.pop();
  const values = Object.entries(what.values ?? {}).filter(([, v]) => v.trim().length > 1).sort((a, b) => b[1].length - a[1].length);
  // Braces of the user's own text are no place for a value.
  if (steps.some((s) => /\{\w+\}/.test(JSON.stringify(s)))) throw new Error("A text in it has words in { }, which a routine uses for what changes.");
  for (const [need, value] of values) steps = mapTexts(steps, (t) => t.split(value).join(`{${need}}`));
  const text = JSON.stringify(steps);
  const needs = values.map(([n]) => n).filter((n) => text.includes(`{${n}}`));
  const say = (what.say ?? []).map((s) => values.reduce((t, [n, v]) => t.replace(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), `{${n}}`), s));
  // What cannot be read back is not written.
  return parseRoutine(writeRoutine({ name: routineName(what.name), say, needs, steps }));
}

/** The steps with their values. */
export function fillRoutine(r: Routine, values: Readonly<Record<string, string>>): RoutineStep[] {
  const missing = r.needs.filter((n) => !values[n]?.trim());
  if (missing.length > 0) throw new Error(`${r.name} needs ${missing.join(" and ")}.`);
  return mapTexts(r.steps, (t) => t.replace(/\{(\w+)\}/g, (all, n: string) => (r.needs.includes(n) ? values[n]! : all)));
}

/** A routine in words, for the user to read before they say yes. */
export function routineText(r: Routine): string {
  const line = (s: RoutineStep, i: number) => {
    if ("open" in s) return `${i + 1}. open ${s.open}`;
    const words = stepText(s, (ref) => (ref === "row" ? "the row" : ref)) ?? (s.do === "key" ? `press ${s.keys}` : s.do === "type" ? `type ${JSON.stringify("text" in s ? s.text : "")}` : s.do === "wait" ? `wait ${s.ms} ms` : s.do);
    return `${i + 1}. ${s.app}: ${words}${everyStep([s]).some((x) => gateByName(x)) ? "  (asks you first)" : ""}`;
  };
  return [`${r.name}${r.say.length > 0 ? `, when you say ${r.say.map((s) => `"${s}"`).join(" or ")}` : ""}${r.needs.length > 0 ? `; it needs ${r.needs.join(", ")}` : ""}`, ...r.steps.map(line)].join("\n");
}

function spelled(said: string, value: string): string {
  const words = value.split(" ").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "['’]"));
  return new RegExp(words.join("[^\\p{L}\\p{N}]+"), "iu").exec(said)?.[0] ?? value;
}

/** The values in what was said, when it is this routine. */
export function saidFor(r: Routine, said: string): Record<string, string> | undefined {
  const plain = normalizeSpeech(said).replace(/^(?:(?:please|now|then|and|can you|could you) )+/, "").replace(/ please$/, "");
  for (const s of r.say) {
    const names: string[] = [];
    const parts = s.split(/\{(\w+)\}/);
    const pattern = parts.map((p, i) => (i % 2 === 1 ? (names.push(p), "(.+?)") : normalizeSpeech(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).map((p) => p.trim()).filter(Boolean).join(" ");
    const m = new RegExp(`^${pattern}$`).exec(plain);
    // All it needs must be in the sentence.
    // The user's own spelling, where it can be found: names have capitals.
    if (m && r.needs.every((n) => names.includes(n))) return Object.fromEntries(names.map((n, i) => [n, spelled(said, m[i + 1]!)]));
  }
  return undefined;
}

export class Routines {
  constructor(
    readonly dir: string,
    /** Which texts the user has said yes to, by their hash: outside the folder, so that a copied folder brings none. */
    private readonly okFile: string,
  ) {}

  private hash = (text: string) => createHash("sha256").update(text).digest("hex");

  private approved(): Set<string> {
    try {
      return new Set((JSON.parse(readFileSync(this.okFile, "utf8")) as string[]).filter((x) => typeof x === "string"));
    } catch {
      return new Set();
    }
  }

  private allow(text: string): void {
    mkdirSync(dirname(this.okFile), { recursive: true, mode: 0o700 });
    writeFileSync(this.okFile, JSON.stringify([...this.approved(), this.hash(text)].slice(-500)), { mode: 0o600 });
    chmodSync(this.okFile, 0o600);
  }

  list(): KnownRoutine[] {
    let files: string[];
    try {
      files = readdirSync(this.dir).filter((f) => /\.ya?ml$/.test(f)).sort();
    } catch {
      return [];
    }
    const ok = this.approved();
    return files.map((f) => {
      const file = join(this.dir, f);
      const name = f.replace(/\.ya?ml$/, "");
      try {
        const text = readFileSync(file, "utf8");
        return { name, file, routine: { ...parseRoutine(text), name }, approved: ok.has(this.hash(text)) };
      } catch (error) {
        return { name, file, approved: false, problem: error instanceof Error ? error.message.split("\n")[0]! : String(error) };
      }
    });
  }

  get(name: string): KnownRoutine | undefined {
    const all = this.list();
    return all.find((r) => r.name === name) ?? all.find((r) => r.name === routineName(name));
  }

  /** Keep one that Fry made from what it did. An older one of that name is not replaced unless asked. */
  save(r: Routine, replace = false): string {
    const file = join(this.dir, `${r.name}.yaml`);
    if (existsSync(file) && !replace) throw new Error(`There is a routine called ${r.name} already.`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const text = writeRoutine(r);
    writeFileSync(file, text, { mode: 0o600 });
    this.allow(text);
    return file;
  }

  /** The user has read it and said yes. `seen`: the text that they were shown. */
  approve(name: string, seen?: Routine): boolean {
    const known = this.get(name);
    if (!known?.routine) return false;
    const text = readFileSync(known.file, "utf8");
    if (seen && JSON.stringify({ ...parseRoutine(text), name: known.name }) !== JSON.stringify(seen)) return false;
    this.allow(text);
    return true;
  }

  remove(name: string): boolean {
    const known = this.get(name);
    if (!known) return false;
    rmSync(known.file);
    return true;
  }

  /** The approved routine for these words, and what they say it needs. */
  said(text: string): { routine: Routine; values: Record<string, string> } | undefined {
    for (const k of this.list()) {
      const values = k.approved && k.routine ? saidFor(k.routine, text) : undefined;
      if (values) return { routine: k.routine!, values };
    }
    return undefined;
  }
}

export interface RoutineResult {
  ok: boolean;
  /** Steps that were done. */
  done: number;
  total: number;
  /** What went wrong. */
  problem?: string;
  /** The user said no to a step: nobody goes on from here. */
  refused?: boolean;
  /** For the model that goes on from here: what was done, and what was not. */
  text: string;
}

export interface RunRoutineOptions {
  /** Asks the user before a risky step; false is a no. */
  ask(why: string): Promise<boolean>;
  /** Why steps in this app are asked about for a reason of the host's own, such as typing in a terminal. */
  risky?(app: string, steps: readonly LiveStep[]): string | undefined;
  signal?: AbortSignal;
}

/** Do a routine, without a model. It ends at the first thing that is not as it was. */
export async function runRoutine(controller: LiveController, routine: Routine, values: Readonly<Record<string, string>>, opts: RunRoutineOptions): Promise<RoutineResult> {
  const steps = fillRoutine(routine, values);
  const words = routineText({ ...routine, steps, say: [], needs: [] }).split("\n").slice(1);
  let done = 0;
  let refused = false;
  const ask = async (why: string) => {
    const yes = await opts.ask(why);
    refused ||= !yes;
    return yes;
  };
  const end = (problem?: string): RoutineResult => ({
    ok: problem === undefined,
    done,
    total: steps.length,
    ...(problem !== undefined ? { problem } : {}),
    ...(refused ? { refused } : {}),
    text: problem === undefined ? `${routine.name}: all ${steps.length} steps done.` : `The routine ${routine.name} stopped after ${done} of ${steps.length} steps: ${problem}\nDone:\n${words.slice(0, done).join("\n") || "nothing"}\nNot done:\n${words.slice(done).join("\n")}`,
  });
  try {
    while (done < steps.length) {
      if (opts.signal?.aborted) return end("It was stopped.");
      const step = steps[done]!;
      if ("open" in step) {
        await controller.openApp(step.open);
        done++;
        continue;
      }
      const group: LiveStep[] = [];
      for (const s of steps.slice(done)) {
        if ("open" in s || s.app !== step.app) break;
        const { app: _app, ...rest } = s;
        group.push(rest as LiveStep);
      }
      if (!(await controller.isOpen(step.app))) await controller.openApp(step.app);
      const why = opts.risky?.(step.app, group);
      if (why && !(await ask(`${step.app}: ${why}`))) return end("The user said no.");
      const out = await controller.act(step.app, group, opts.signal, { ask, exact: true });
      done += out.done;
      if (!out.ok) return end(out.problem ?? "It did not go as before.");
    }
    return end();
  } catch (error) {
    if (error instanceof LiveError || (error instanceof Error && error.name === "HelperError")) return end(error.message);
    throw error;
  }
}
