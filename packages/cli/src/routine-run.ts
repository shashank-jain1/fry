/**
 * Routines with nobody at the keyboard (Phase 15 §7): on a schedule, and as a step of a workflow.
 * Live control starts for the routine alone and ends with it.
 */
import type { LiveHost } from "@fry/core";
import { type FryLive, type LiveConfig, type HelperApi, type Routine, type Routines, startLive } from "@fry/live";
import { doRoutine, riskyApp } from "./routine-command.js";

export interface RoutineRun {
  name: string;
  values: Record<string, string>;
  /** Asks the user before a risky step; false is a no. */
  ask(why: string): Promise<boolean>;
  signal?: AbortSignal;
}

export type RoutineRunner = (run: RoutineRun) => Promise<{ ok: boolean; text: string }>;

export interface RoutineRunnerOptions {
  dataDir: string;
  routines: Routines;
  config?: LiveConfig;
  cardsDir?: string;
  notice?(text: string): void;
  /** A helper already running (tests). */
  helper?: HelperApi;
  /** The user was at the computer when it began: how long to wait, and how often to try. */
  waitMs?: number;
  tries?: number;
}

/** The apps a routine uses: it gets no others. */
export const routineApps = (r: Routine): string[] => [...new Set(r.steps.map((s) => ("open" in s ? s.open : s.app)))];

/** Why this routine cannot be started later, when nobody is there to put it right. */
export function routineProblem(routines: Routines, name: string, values: Record<string, unknown>): string | undefined {
  const known = routines.get(name);
  if (!known) return `There is no routine "${name}". \`fry routine\` lists them.`;
  if (!known.routine) return `${known.file} cannot be read: ${known.problem}`;
  if (!known.approved) return `${known.name} is new or was changed. Read and allow it first: fry routine ok ${known.name}`;
  const missing = known.routine.needs.filter((n) => values[n] === undefined || values[n] === "");
  if (missing.length > 0) return `${known.name} needs ${missing.map((n) => `${n}=…`).join(" and ")}.`;
  const unknown = Object.keys(values).filter((n) => !known.routine!.needs.includes(n));
  return unknown.length > 0 ? `${known.name} has no "${unknown[0]}".` : undefined;
}

export function routineRunner(opts: RoutineRunnerOptions): RoutineRunner {
  let busy = false;
  return async ({ name, values, ask, signal }) => {
    const problem = routineProblem(opts.routines, name, values);
    if (problem) return { ok: false, text: problem };
    // One screen: two at once would type into each other's windows.
    if (busy) return { ok: false, text: "Another routine is using the screen." };
    busy = true;
    try {
      const routine = opts.routines.get(name)!.routine!;
      const tries = opts.tries ?? 5;
      for (let n = 1; ; n++) {
        const out = await once(opts, routine, values, ask, signal);
        // The user had the mouse or keyboard before anything was done: theirs first, Fry later.
        if (!out.tookOver || out.done > 0 || n >= tries || signal?.aborted) return { ok: out.ok, text: out.tookOver && out.done === 0 ? `${name} was not done: you were using the computer.` : out.text };
        opts.notice?.(`${name} waits: you are using the computer.`);
        await pause(opts.waitMs ?? 60_000, signal);
      }
    } finally {
      busy = false;
    }
  };
}

async function once(opts: RoutineRunnerOptions, routine: Routine, values: Record<string, string>, ask: RoutineRun["ask"], signal?: AbortSignal): Promise<{ ok: boolean; done: number; text: string; tookOver: boolean }> {
  const stop = new AbortController();
  const outer = () => stop.abort();
  signal?.addEventListener("abort", outer, { once: true });
  let asking = 0;
  let quietUntil = 0;
  let tookOver = false;
  let live: FryLive | undefined;
  try {
    live = await startLive({
      dataDir: opts.dataDir,
      apps: routineApps(routine),
      ...(opts.config ? { config: opts.config } : {}),
      ...(opts.cardsDir ? { cardsDir: opts.cardsDir } : {}),
      ...(opts.helper ? { helper: opts.helper } : {}),
      imagesAllowed: () => false,
      risky: riskyApp,
      // Someone who answers a question on this computer moves its mouse.
      working: () => asking === 0 && Date.now() >= quietUntil,
      onPause: () => {
        tookOver = true;
        stop.abort();
      },
    });
    const call = [routine.name, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join(" ");
    const out = await doRoutine(opts.routines, live.controller, call, async (why) => {
      asking++;
      try {
        return await ask(why);
      } finally {
        asking--;
        quietUntil = Date.now() + 1500;
      }
    }, stop.signal);
    return { ok: out.ok, done: out.done, text: out.text, tookOver };
  } catch (error) {
    return { ok: false, done: 0, text: error instanceof Error ? error.message : String(error), tookOver };
  } finally {
    signal?.removeEventListener("abort", outer);
    await live?.close().catch(() => {});
  }
}

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    const t = setTimeout(end, ms);
    function end() {
      clearTimeout(t);
      signal?.removeEventListener("abort", end);
      done();
    }
    signal?.addEventListener("abort", end, { once: true });
  });

/** Routines for workflows that run where there is no terminal to take live control from. */
export const routineHost = (run: RoutineRunner): LiveHost => ({ routine: run });
