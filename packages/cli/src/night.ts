import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  atBase,
  catchUp,
  closeCopy,
  commitWork,
  type Copy,
  type CopyChange,
  copyChanges,
  copyPatch,
  gitRoot,
  mergeWork,
  openCopy,
  type PermissionMode,
  receiptOf,
  receiptText,
  reopenCopy,
  type Session,
  unresolved,
  writeWork,
} from "@fry/core";
import type { WorkerHost } from "./worker.js";

/**
 * Night shift (Phase 16 §2): a list of tasks and a limit on the money. Each task runs in its own copy
 * of the project, nothing is brought in, and in the morning there is a report with receipts and one yes
 * or no for each. Nobody is there to ask, so what would be asked is refused.
 */
export type NightStatus = "waiting" | "running" | "done" | "partly" | "failed" | "nothing" | "taken" | "dropped";

export interface NightTask {
  n: number;
  text: string;
  status: NightStatus;
  sessionId?: string;
  copy?: Copy;
  changes?: CopyChange[];
  checks?: { command: string; passed?: boolean; before?: boolean }[];
  /** What it says itself; the receipt is what Fry saw. */
  report?: string;
  receipt?: string;
  why?: string;
  /** Its work no longer fits the folder; going on means fitting it in. */
  clash?: boolean;
  /** How often something was refused because nobody was there. */
  refused?: number;
  cost: number;
  ms?: number;
}

export interface Night {
  id: string;
  cwd: string;
  mode: PermissionMode;
  model?: string;
  usd: number;
  /** Nothing new is begun after this time, and what runs is stopped. */
  until?: number;
  atOnce: number;
  checks: string[];
  startedAt: number;
  endedAt?: number;
  tasks: NightTask[];
}

export const NIGHT_USAGE = [
  "Usage: fry night <file with a list | \"task\" \"task\" …> --budget <dollars>",
  "  --hours <n>      Stop after this long",
  "  --at-once <n>    How many work at the same time (1, up to 4)",
  "  --check <cmd>    Run on each result; the project's own checks when left out",
  "  --mode <mode>    auto (default), auto-edit or full",
  "Afterwards, here, in Fry (/night) or in your chat:",
  "  fry night              The report",
  "  fry night show 2       All about one: receipt, reply and changes",
  "  fry night yes 2        Bring its work into your folder, uncommitted",
  "  fry night no 2         Throw its work away",
  "  fry night go           Go on with what did not run or did not finish",
].join("\n");

const folder = (dataDir: string) => join(dataDir, "nights");
const fileOf = (dataDir: string, id: string) => join(folder(dataDir), `${id}.json`);

export function saveNight(dataDir: string, night: Night): void {
  mkdirSync(folder(dataDir), { recursive: true, mode: 0o700 });
  const file = fileOf(dataDir, night.id);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(night, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** The last night, of this folder's project when one is given. */
export function lastNight(dataDir: string, cwd?: string): Night | undefined {
  let names: string[];
  try {
    names = readdirSync(folder(dataDir)).filter((f) => f.endsWith(".json")).sort().reverse();
  } catch {
    return undefined;
  }
  for (const name of names) {
    try {
      const night = JSON.parse(readFileSync(join(folder(dataDir), name), "utf8")) as Night;
      if (!cwd || night.cwd === cwd) return night;
    } catch {
      // Half written by a computer that went off.
    }
  }
  return undefined;
}

/** Tasks from a Markdown list: one per top-level item, with what is indented under it. Ticked ones are done. */
export function tasksIn(text: string): string[] {
  const items: { text: string[]; done: boolean }[] = [];
  let open = false;
  for (const line of text.split(/\r?\n/)) {
    const item = /^(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
    if (item) {
      items.push({ text: [item[2]!], done: item[1]?.toLowerCase() === "x" });
      open = true;
    } else if (open && /^\s+\S/.test(line)) items.at(-1)!.text.push(line.trim());
    else if (line.trim()) open = false;
  }
  return items.filter((i) => !i.done).map((i) => i.text.join("\n").trim()).filter(Boolean);
}

export function newNight(o: { cwd: string; tasks: string[]; usd: number; mode?: PermissionMode; model?: string; hours?: number; atOnce?: number; checks?: string[] }, now = Date.now()): Night {
  return {
    id: new Date(now).toISOString().slice(0, 23).replace(/[-:T.]/g, ""),
    cwd: o.cwd,
    mode: o.mode ?? "auto",
    ...(o.model ? { model: o.model } : {}),
    usd: o.usd,
    ...(o.hours ? { until: now + o.hours * 3_600_000 } : {}),
    atOnce: Math.min(4, Math.max(1, o.atOnce ?? 1)),
    checks: o.checks ?? [],
    startedAt: now,
    tasks: o.tasks.map((text, i) => ({ n: i + 1, text, status: "waiting", cost: 0 })),
  };
}

export interface NightRun {
  host: Pick<WorkerHost, "open">;
  dataDir: string;
  print(line: string): void;
  signal: AbortSignal;
  /** Keep the computer awake until the returned function is called. */
  awake?(): () => void;
}

const NOTE = [
  "You work alone at night, in your own copy of the project. Nobody can answer: decide what is unclear yourself, with ask_user and an `assume`, so that the user can see it in the morning. What would need leave is refused; find another way or say what is missing.",
  "Do this one task and nothing else. Check your work. Do not commit, push or publish: the user looks at the result in the morning and decides.",
  "End with a short report: what you did, what you could not do, and what the user should look at.",
].join("\n");

const spent = (night: Night) => night.tasks.reduce((n, t) => n + t.cost, 0);
const firstLine = (t: string, max = 90) => {
  const l = t.split("\n")[0]!.trim();
  return l.length > max ? `${l.slice(0, max - 1)}…` : l;
};

/** Run what waits. Every step is saved, so that a computer that goes off loses one task's last minutes at most. */
export async function runNight(night: Night, run: NightRun): Promise<void> {
  const save = () => saveNight(run.dataDir, night);
  const stop = new AbortController();
  const halt = () => stop.abort();
  run.signal.addEventListener("abort", halt, { once: true });
  if (run.signal.aborted) halt();
  const timer = night.until ? setTimeout(halt, Math.max(0, Math.min(night.until - Date.now(), 2 ** 31 - 1))) : undefined;
  const sleepy = run.awake?.();
  const promised = new Map<NightTask, number>();
  const queue = night.tasks.filter((t) => t.status === "waiting");
  delete night.endedAt;
  save();
  const worker = async () => {
    for (;;) {
      const task = queue[0];
      if (!task || stop.signal.aborted) return;
      // What earlier tasks left over goes to the ones that follow.
      const left = night.usd - spent(night) - [...promised].reduce((n, [t, usd]) => n + Math.max(0, usd - t.cost), 0);
      const share = left / queue.length;
      if (share < 0.01) return;
      queue.shift();
      promised.set(task, task.cost + share);
      run.print(`${task.n}. ${firstLine(task.text)} …`);
      task.status = "running";
      delete task.why;
      save();
      const from = Date.now();
      try {
        await work(night, task, share, run, stop.signal, save);
      } catch (error) {
        task.status = stop.signal.aborted ? "partly" : "failed";
        task.why = error instanceof Error ? error.message : String(error);
      }
      task.ms = (task.ms ?? 0) + Date.now() - from;
      promised.delete(task);
      save();
      run.print(`${row(task)}`);
    }
  };
  try {
    await Promise.all(Array.from({ length: night.atOnce }, worker));
  } finally {
    clearTimeout(timer);
    run.signal.removeEventListener("abort", halt);
    sleepy?.();
    const why = run.signal.aborted ? "you stopped the night" : stop.signal.aborted ? "the time was over" : "the money was spent";
    for (const t of queue) t.why = `Not begun: ${why}.`;
    night.endedAt = Date.now();
    save();
  }
}

async function work(night: Night, task: NightTask, usd: number, run: NightRun, signal: AbortSignal, save: () => void): Promise<void> {
  const again = task.copy !== undefined && task.sessionId !== undefined;
  task.copy = task.copy ? await reopenCopy(task.copy) : await openCopy({ cwd: night.cwd, dataDir: run.dataDir, run: `night-${night.id}`, id: `task-${task.n}` });
  const { copy } = task;
  save();
  const fit = task.clash && again ? await fitIn(copy) : undefined;
  const before = task.cost;
  const opened = await run.host.open({
    cwd: copy.cwd,
    trustAs: night.cwd,
    mode: night.mode,
    ...(night.model ? { model: night.model } : {}),
    // The limit counts the whole session, also what it spent before it was gone on with.
    budget: { usd: before + usd },
    systemPromptAppend: NOTE,
    services: { memoryWrites: "ask" },
    ...(again ? { resumeId: task.sessionId! } : {}),
  });
  const { session } = opened;
  task.sessionId = session.id;
  save();
  let reason = "error";
  let error: string | undefined;
  const off = session.subscribe((e) => {
    if (e.type === "permission.requested") {
      task.refused = (task.refused ?? 0) + 1;
      session.respond(e.request.callId, { decision: "deny", feedback: "The user is asleep and cannot allow this. Do it without, or report what is missing." });
    } else if (e.type === "assistant.message" && e.error) error = e.error;
    else if (e.type === "turn.ended") reason = e.reason;
    if (e.type === "assistant.message" || e.type === "tool.result") task.cost = Math.max(task.cost, session.stats().total.cost);
  });
  const abort = () => session.abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) throw new Error("It was stopped before it began.");
    await session.prompt(fit ?? (again ? "Go on with the task where you stopped, and finish it." : task.text));
    task.cost = Math.max(task.cost, session.stats().total.cost);
    task.report = lastWords(session);
    await commitWork(copy, firstLine(task.text));
    task.changes = await copyChanges(copy);
    const receipt = receiptOf(session.events(), { all: true });
    if (receipt) task.receipt = receiptText(receipt);
    const left = fit ? await unresolved(copy) : [];
    if (reason === "done" && left.length > 0) {
      task.status = "partly";
      task.why = `Both versions are still in ${left.join(", ")}.`;
    } else if (reason === "done") {
      delete task.clash;
      task.status = task.changes.length > 0 ? "done" : "nothing";
      if (task.changes.length > 0) await check(night, task, copy, session, signal);
    } else {
      task.status = reason === "error" ? "failed" : "partly";
      task.why = reason === "budget" ? "Its share of the money was spent." : signal.aborted ? "It was stopped before the end." : (error ?? `It ended early (${reason}).`);
    }
  } finally {
    off();
    signal.removeEventListener("abort", abort);
    await opened.dispose();
    // The folder goes, the branch with the work stays. With nothing on it, both go.
    if (existsSync(copy.path)) {
      const keep = !task.changes || task.changes.length > 0;
      await commitWork(copy, firstLine(task.text)).catch(() => {});
      await closeCopy(copy, { deleteBranch: !keep }).catch(() => {});
      if (!keep) {
        delete task.copy;
        if (task.status === "partly" || task.status === "failed") delete task.sessionId;
      }
    }
  }
}

/** Put the user's newer version into the copy, and say what the model has to do about it. */
async function fitIn(copy: Copy): Promise<string> {
  const merged = await mergeWork(copy);
  await catchUp(copy, merged);
  return [
    "The project has changed since you did this task, and your work no longer fits. Your copy has the newer version now, with your work in it.",
    merged.conflicts.length > 0 ? `Both versions of the same places are in ${merged.conflicts.join(", ")}, between <<<<<<< and >>>>>>>. Keep what is in the user's folder and add what your task needs; leave no markers.` : "It fits as it is; look it over once.",
    "Then check it again.",
  ].join("\n");
}

const CHECK_SECONDS = 600;

/** Run on the result as it is on the branch. One that failed before the work, too, says nothing about it. */
async function check(night: Night, task: NightTask, copy: Copy, session: Session, signal: AbortSignal): Promise<void> {
  task.checks = [];
  for (const command of night.checks) {
    if (signal.aborted) return;
    const r = await session.check(command, signal, CHECK_SECONDS);
    if (!r || r.exitCode === null) task.checks.push({ command });
    else if (r.exitCode === 0) task.checks.push({ command, passed: true });
    else {
      const was = await atBase(copy, () => session.check(command, signal, CHECK_SECONDS));
      const before = was !== undefined && was.exitCode !== 0 && was.exitCode !== null;
      task.checks.push({ command, passed: false, ...(before ? { before: true } : {}) });
      if (!before) {
        task.status = "failed";
        task.why = `${command} fails with its work, and did not before.`;
      }
    }
  }
}

function lastWords(session: Session): string {
  const last = session.events().findLast((e) => e.type === "assistant.message");
  return last?.type === "assistant.message" ? last.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim() : "";
}

const MARK: Record<NightStatus, string> = { waiting: "○", running: "…", done: "✓", partly: "◐", failed: "✗", nothing: "–", taken: "✓", dropped: "–" };
const SAYS: Record<NightStatus, string> = { waiting: "not begun", running: "was cut off", done: "ready", partly: "did a part", failed: "failed", nothing: "changed nothing", taken: "in your folder", dropped: "thrown away" };
const money = (n: number) => `$${n.toFixed(2)}`;

function row(t: NightTask): string {
  const facts: string[] = [];
  if (t.changes?.length) facts.push(`${t.changes.length} file${t.changes.length === 1 ? "" : "s"} +${t.changes.reduce((n, c) => n + c.added, 0)} −${t.changes.reduce((n, c) => n + c.removed, 0)}`);
  for (const c of t.checks ?? []) facts.push(`${c.command} ${c.passed ? "passed" : c.passed === false ? (c.before ? "failed, as before its work" : "failed") : "could not run"}`);
  if (t.refused) facts.push(`${t.refused} thing${t.refused === 1 ? "" : "s"} refused, as nobody was there`);
  if (t.cost > 0) facts.push(money(t.cost));
  const why = t.status === "taken" || t.status === "dropped" ? undefined : t.why;
  return `${MARK[t.status]} ${t.n}. ${firstLine(t.text)}\n   ${[SAYS[t.status], ...facts].join(" · ")}${why ? `\n   ${firstLine(why, 200)}` : ""}${t.status === "nothing" && t.report ? `\n   It says: ${firstLine(t.report.replace(/\s+/g, " "), 240)}` : ""}`;
}

const canGoOn = (t: NightTask) => t.status === "waiting" || t.status === "running" || t.status === "partly";
const canTake = (t: NightTask) => t.copy !== undefined && (t.changes?.length ?? 0) > 0 && t.status !== "taken" && t.status !== "dropped";

export function nightReport(night: Night): string {
  const at = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const lines = [`Night of ${new Date(night.startedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long" })} in ${night.cwd}: ${at(night.startedAt)} to ${night.endedAt ? at(night.endedAt) : "now"}, ${money(spent(night))} of ${money(night.usd)}`, ""];
  for (const t of night.tasks) lines.push(row(t));
  const open = night.tasks.filter(canTake);
  if (open.length > 0) lines.push("", `Nothing is in your folder yet. For each: show ${open[0]!.n} · yes ${open[0]!.n} · no ${open[0]!.n}`);
  if (night.endedAt && night.tasks.some(canGoOn)) lines.push("`fry night go` goes on with what is not finished.");
  return lines.join("\n");
}

/** The report and the answers to it: the same in the shell, in Fry and in a chat. */
export async function nightAnswer(dataDir: string, arg: string, cwd?: string): Promise<string> {
  const night = lastNight(dataDir, cwd);
  if (!night) return "No night shift yet. In a project: `fry night tasks.md --budget 5`.";
  const [what = "", ...rest] = arg.trim().toLowerCase().split(/[\s,]+/);
  if (!what || what === "report") return nightReport(night);
  if (!["show", "yes", "no"].includes(what)) return "Use show 2, yes 2 or no 2; without anything it shows the report.";
  const which = rest[0] === "all" && what !== "show" ? night.tasks.filter(canTake).map((t) => t.n) : rest.map(Number);
  if (which.length === 0) return rest[0] === "all" ? "Nothing is left to decide." : `Which one? For example: ${what} 2`;
  const said: string[] = [];
  for (const n of which) {
    const task = night.tasks.find((t) => t.n === n);
    if (!task) said.push(`There is no task ${rest[which.indexOf(n)]}.`);
    else if (what === "show") said.push(await show(task));
    else if (!canTake(task)) said.push(`${n}: ${task.status === "taken" ? "it is in your folder already" : task.status === "dropped" ? "it was thrown away" : "it has no work to decide on"}.`);
    else said.push(what === "yes" ? await take(task) : await drop(task));
    saveNight(dataDir, night);
  }
  return said.join("\n");
}

async function show(t: NightTask): Promise<string> {
  const parts = [row(t), t.text.includes("\n") ? `Asked:\n${t.text}` : "", t.receipt ?? "", t.report ? `It says:\n${t.report}` : ""];
  if (canTake(t)) parts.push(await copyPatch(t.copy!, 20_000).catch((e: unknown) => `Its changes cannot be read: ${e instanceof Error ? e.message : String(e)}`));
  if (t.sessionId) parts.push(`The whole conversation: fry --resume ${t.sessionId.slice(-8)}`);
  return parts.filter(Boolean).join("\n\n");
}

async function take(t: NightTask): Promise<string> {
  const copy = t.copy!;
  for (let tries = 0; tries < 5; tries++) {
    const merged = await mergeWork(copy);
    if (merged.conflicts.length > 0) {
      t.clash = true;
      t.status = "partly";
      t.why = `It no longer fits your folder: ${merged.conflicts.join(", ")}.`;
      return `${t.n}: not brought in. You, or another task, changed the same places since: ${merged.conflicts.join(", ")}. Nothing was written. \`fry night go\` fits it in, or: no ${t.n}`;
    }
    if (!(await writeWork(copy, merged))) continue;
    t.status = "taken";
    await closeCopy(copy, { deleteBranch: true }).catch(() => {});
    const checked = t.checks?.some((c) => c.passed) && !merged.unchanged ? " Your folder has changed since it was checked, so run the checks once more." : "";
    return `${t.n}: in your folder, not committed: ${[...merged.write, ...merged.remove].join(", ") || "it was all there already"}.${checked}`;
  }
  return `${t.n}: not brought in, as its files keep changing in your folder. Try again.`;
}

async function drop(t: NightTask): Promise<string> {
  await closeCopy(t.copy!, { deleteBranch: true });
  t.status = "dropped";
  return `${t.n}: thrown away.`;
}

/** Keep the computer from going to sleep while Fry works. Best effort: false when it cannot. */
export function keepAwake(platform: NodeJS.Platform = process.platform): () => void {
  const [command, args] = platform === "darwin" ? ["caffeinate", ["-i", "-w", String(process.pid)]] : platform === "linux" ? ["systemd-inhibit", ["--what=idle:sleep", "--who=Fry", "--why=The night shift is at work", "tail", `--pid=${process.pid}`, "-f", "/dev/null"]] : [];
  if (!command) return () => {};
  const child = spawn(command as string, args as string[], { stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  return () => void child.kill();
}

export interface NightCommand {
  dataDir: string;
  cwd: string;
  host(): NightRun["host"];
  print(line: string): void;
  options: { budget?: string; hours?: string; atOnce?: string; check?: string[]; mode?: PermissionMode; model?: string };
  checks?: string[];
  notify?(title: string, text: string): void;
  awake?: NightRun["awake"];
  signal?: AbortSignal;
}

export async function nightCommand(args: readonly string[], ctx: NightCommand): Promise<number> {
  const { print, dataDir, options: o } = ctx;
  const cwd = resolve(ctx.cwd);
  const [first = ""] = args;
  if (args.length === 0 || ["show", "yes", "no", "report"].includes(first)) {
    const here = lastNight(dataDir, cwd);
    print(await nightAnswer(dataDir, args.join(" "), here ? cwd : undefined));
    return 0;
  }
  if (first === "help") return print(NIGHT_USAGE), 0;
  const fail = (text: string) => (print(text), 2);
  const number = (text: string | undefined, name: string) => {
    if (text === undefined) return undefined;
    const n = Number(text);
    if (!(n > 0)) throw new Error(`${name} must be a number above 0.`);
    return n;
  };
  let night: Night;
  try {
    const usd = number(o.budget, "--budget");
    const hours = number(o.hours, "--hours");
    const atOnce = number(o.atOnce, "--at-once");
    if (o.mode && !["auto", "auto-edit", "full"].includes(o.mode)) return fail("A night shift needs --mode auto, auto-edit or full: in the others somebody has to say yes.");
    await gitRoot(cwd);
    if (first === "go") {
      const last = lastNight(dataDir, cwd);
      const open = last?.tasks.filter(canGoOn) ?? [];
      if (!last || open.length === 0) return fail("Nothing is left to go on with here.");
      night = last;
      for (const t of open) t.status = "waiting";
      night.usd = usd ? spent(night) + usd : night.usd;
      if (night.usd - spent(night) < 0.01) return fail("The money of that night is spent. Give more: fry night go --budget 3");
      delete night.until;
      if (hours) night.until = Date.now() + hours * 3_600_000;
    } else {
      const file = args.length === 1 ? (isAbsolute(first) ? first : join(cwd, first)) : undefined;
      const tasks = file && existsSync(file) ? tasksIn(readFileSync(file, "utf8")) : [...args];
      if (tasks.length === 0) return fail(`${first} has no open tasks. One per line, as a list: - Fix the login`);
      if (file && !existsSync(file) && /\.(md|txt)$/i.test(first)) return fail(`There is no file ${first}.`);
      if (usd === undefined) return fail("How much may the night cost at most? For example: --budget 5");
      night = newNight({ cwd, tasks, usd, checks: o.check ?? ctx.checks ?? [], ...(o.mode ? { mode: o.mode } : {}), ...(o.model ? { model: o.model } : {}), ...(hours ? { hours } : {}), ...(atOnce ? { atOnce } : {}) });
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const waiting = night.tasks.filter((t) => t.status === "waiting").length;
  print(`${waiting} task${waiting === 1 ? "" : "s"}, ${money(night.usd - spent(night))} at most${night.until ? `, until ${new Date(night.until).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : ""}. Each works in its own copy; your folder stays as it is. Leave this open. Ctrl+C stops, and keeps what is done.`);
  await runNight(night, { host: ctx.host(), dataDir, print, signal: ctx.signal ?? new AbortController().signal, ...(ctx.awake ? { awake: ctx.awake } : {}) });
  print(`\n${nightReport(night)}`);
  const ready = night.tasks.filter((t) => t.status === "done").length;
  ctx.notify?.("The night shift is over", `${ready} of ${night.tasks.length} ready. fry night shows the report.`);
  return 0;
}
