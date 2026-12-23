import type { Mark } from "./proof.js";
import { isAbsolute, relative, sep } from "node:path";
import type { ProjectFacts } from "./project.js";

/** Problems a type checker or linter reports, and which of them are new (Phase 12 §4). */

export interface Problem {
  path: string;
  line: number;
  column?: number;
  message: string;
}

const PATTERNS: RegExp[] = [
  // tsc: src/a.ts(4,2): error TS2339: …
  /^(?<path>[^\s(][^(\n]*)\((?<line>\d+),(?<col>\d+)\): error (?<msg>.+)$/,
  // tsc --pretty, pyright: src/a.ts:4:2 - error TS2339: …
  /^\s*(?<path>[^\s:][^:\n]*(?::\\[^:\n]*)?):(?<line>\d+):(?<col>\d+) - error:? ?(?<msg>.+)$/,
  // mypy, cargo --message-format short, eslint unix: a.py:3:1: error: …
  /^\s*(?<path>[^\s:][^:\n]*):(?<line>\d+)(?::(?<col>\d+))?: (?:fatal )?error(?:\[[A-Z]\d+\])?: ?(?<msg>.+)$/,
  // go vet, ruff concise: ./a.go:3:2: …  /  a.py:1:8: F401 …
  /^\s*(?:vet: )?(?<path>[^\s:][^:\n]*\.(?:go|py)):(?<line>\d+):(?<col>\d+): (?!warning|note)(?<msg>.+)$/,
];

export function parseProblems(output: string, root: string): Problem[] {
  const out: Problem[] = [];
  for (const line of output.replace(/\u001b\[[0-9;]*m/g, "").split("\n")) {
    for (const re of PATTERNS) {
      const g = re.exec(line.trimEnd())?.groups;
      if (!g) continue;
      const raw = g.path!.replace(/^\.[/\\]/, "");
      const path = (isAbsolute(raw) ? relative(root, raw) : raw).split(sep).join("/");
      out.push({ path, line: Number(g.line), ...(g.col ? { column: Number(g.col) } : {}), message: g.msg!.trim() });
      break;
    }
  }
  return out;
}

/** The same problem keeps its name when lines above it move. */
const key = (p: Problem) => `${p.path}\u0000${p.message}`;

/** Problems in `now` that were not in `before`, counting repeats. */
export function newProblems(before: readonly Problem[], now: readonly Problem[]): Problem[] {
  const left = new Map<string, number>();
  for (const p of before) left.set(key(p), (left.get(key(p)) ?? 0) + 1);
  return now.filter((p) => {
    const n = left.get(key(p)) ?? 0;
    if (n > 0) left.set(key(p), n - 1);
    return n === 0;
  });
}

const SHOWN = 10;

/** The note after a step: new problems, files the turn changed first. */
export function problemsText(fresh: readonly Problem[], older: number, changed: ReadonlySet<string>, compared: boolean): string {
  const files = new Map<string, Problem[]>();
  for (const p of [...fresh].sort((a, b) => Number(changed.has(b.path)) - Number(changed.has(a.path)))) files.set(p.path, [...(files.get(p.path) ?? []), p]);
  const lines = [`Checks: ${fresh.length}${compared ? " new" : ""} problem${fresh.length === 1 ? "" : "s"} in ${[...files.keys()].slice(0, 3).join(", ")}${files.size > 3 ? ` and ${files.size - 3} more files` : ""}`];
  let shown = 0;
  for (const [path, list] of files) {
    if (shown >= SHOWN) break;
    lines.push(`${path}${changed.has(path) ? "" : " (not changed by you, broken by the change)"}`);
    for (const p of list) if (shown++ < SHOWN) lines.push(`  ${p.line}${p.column ? `:${p.column}` : ""}  ${p.message.slice(0, 300)}`);
  }
  if (fresh.length > SHOWN) lines.push(`… and ${fresh.length - SHOWN} more.`);
  if (!compared) lines.push("(Some of these may have been there before.)");
  else if (older > 0) lines.push(`(${older} older problem${older === 1 ? "" : "s"}, not from you.)`);
  return lines.join("\n");
}

export interface CommandResult {
  output: string;
  exitCode: number | null;
}

export interface QuickHost {
  root: string;
  facts(): ProjectFacts;
  /**
   * Run a command as the model's would run: same approval, same sandbox. Undefined when it may not
   * run without asking.
   */
  run(command: string, signal: AbortSignal): Promise<CommandResult | undefined>;
  /** The changed code as it is now. */
  mark?(): Promise<Mark>;
  /** A look at the changed code is done: whether it found nothing new. */
  checked?(command: string, ok: boolean, mark: Mark): void;
}

/** The checks fast enough to run by themselves: the type checker, and the syntax of plain JavaScript. */
export function quickCommands(facts: ProjectFacts, changed: readonly string[]): { command: string; whole: boolean }[] {
  const out: { command: string; whole: boolean }[] = [];
  if (facts.types && !/\b(make|gradle|mvn)\b/.test(facts.types)) out.push({ command: facts.types, whole: true });
  else {
    const scripts = changed.filter((p) => /\.[cm]?js$/.test(p) && /^[\w./@+-]+$/.test(p) && !p.startsWith("-"));
    if (scripts.length > 0 && scripts.length <= 20) out.push({ command: scripts.map((p) => `node --check ${p}`).join(" && "), whole: false });
  }
  return out;
}

/** node --check prints the place on one line and the reason a few lines on. */
function syntaxProblems(output: string, root: string): Problem[] {
  const m = /^(?:file:\/\/)?(\S.*):(\d+)\n[\s\S]*?^(\w*Error: .+)$/m.exec(output);
  if (!m) return [];
  const path = isAbsolute(m[1]!) ? relative(root, m[1]!) : m[1]!;
  return [{ path: path.split(sep).join("/"), line: Number(m[2]), message: m[3]! }];
}

/**
 * Runs the quick checks in the background after changes, compares them with a run from before
 * the first change, and gives each new problem once.
 */
export class QuickChecks {
  private before: Problem[] | undefined;
  private baseline: { promise: Promise<void>; controller: AbortController; done: boolean } | undefined;
  private running: { promise: Promise<void>; controller: AbortController } | undefined;
  private found: { fresh: Problem[]; older: number; compared: boolean } | undefined;
  private told = new Set<string>();
  private readonly changed = new Set<string>();
  /** Set when a check may not run without asking, or took too long: not tried again this session. */
  private off = false;

  constructor(private readonly host: QuickHost) {}

  /** A new turn: what is there now is what counts as old. */
  begin(): void {
    this.stop();
    this.before = undefined;
    this.baseline = undefined;
    this.found = undefined;
    this.told.clear();
    this.changed.clear();
  }

  stop(): void {
    this.baseline?.controller.abort();
    this.running?.controller.abort();
    this.running = undefined;
  }

  /** Before the first change: note the problems that are there already. */
  prepare(): void {
    if (this.off || this.baseline || this.changed.size > 0) return;
    const command = quickCommands(this.host.facts(), []).find((c) => c.whole);
    if (!command) return;
    const controller = new AbortController();
    const mark = { promise: Promise.resolve(), controller, done: false };
    mark.promise = this.look(command.command, controller.signal).then((p) => {
      if (controller.signal.aborted) return;
      mark.done = true;
      this.before = p;
    });
    this.baseline = mark;
  }

  /** A change is about to be made: give the first look a moment to finish; after that it would see the change. */
  async beforeChange(waitMs = 2000): Promise<void> {
    this.prepare();
    const b = this.baseline;
    if (!b || b.done || this.changed.size > 0) return;
    await Promise.race([b.promise, new Promise((r) => setTimeout(r, waitMs).unref())]);
    if (!b.done) b.controller.abort();
  }

  /** Files changed: look again. A look that is under way is out of date. */
  changedFiles(paths: readonly string[]): void {
    for (const p of paths) this.changed.add(p);
    if (this.off) return;
    this.running?.controller.abort();
    this.found = undefined;
    const commands = quickCommands(this.host.facts(), [...this.changed]);
    if (commands.length === 0) return;
    const controller = new AbortController();
    const mine = {
      controller,
      promise: (async () => {
        const mark = await this.host.mark?.();
        const all: Problem[] = [];
        let compared = true;
        for (const c of commands) {
          const p = await this.look(c.command, controller.signal);
          if (!p || controller.signal.aborted) return;
          if (c.whole && !this.before) compared = false;
          all.push(...p);
        }
        const fresh = compared ? newProblems(this.before ?? [], all) : all.filter((p) => this.changed.has(p.path));
        this.found = { fresh, older: all.length - fresh.length, compared };
        // Judged by what is new, not by the exit code: old problems are not the change's.
        if (mark && (compared || all.length === 0)) for (const c of commands) this.host.checked?.(c.command, fresh.length === 0, mark);
      })(),
    };
    this.running = mine;
    void mine.promise.catch(() => {}).then(() => {
      if (this.running === mine) this.running = undefined;
    });
  }

  private async look(command: string, signal: AbortSignal): Promise<Problem[] | undefined> {
    const started = Date.now();
    const result = await this.host.run(command, signal);
    if (signal.aborted) return undefined;
    if (!result) {
      this.off = true;
      return undefined;
    }
    // A check that takes half a minute is not a quick one here.
    if (Date.now() - started > 30_000) this.off = true;
    if (/^node --check/.test(command)) return result.exitCode === 0 ? [] : syntaxProblems(result.output, this.host.root);
    const problems = parseProblems(result.output, this.host.root);
    // It failed without naming a place: a broken setup, not the model's doing.
    if (result.exitCode !== 0 && problems.length === 0) return undefined;
    return problems;
  }

  /** New problems nobody was told about yet, waiting for a look that is under way for at most `waitMs`. */
  async news(waitMs: number): Promise<string | undefined> {
    if (this.running && waitMs > 0) await Promise.race([this.running.promise.catch(() => {}), new Promise((r) => setTimeout(r, waitMs).unref())]);
    if (!this.found) return undefined;
    const untold = this.found.fresh.filter((p) => !this.told.has(key(p)));
    if (untold.length === 0) return undefined;
    for (const p of untold) this.told.add(key(p));
    return problemsText(untold, this.found.older, this.changed, this.found.compared);
  }

  /** What is still wrong, told or not. Undefined when nothing is, or when it is not known. */
  async left(waitMs: number): Promise<{ count: number; text: string } | undefined> {
    if (this.running) await Promise.race([this.running.promise.catch(() => {}), new Promise((r) => setTimeout(r, waitMs).unref())]);
    const f = this.found;
    // Without a run from before, they may be old: not a reason to send anything back.
    if (!f || !f.compared || f.fresh.length === 0) return undefined;
    return { count: f.fresh.length, text: problemsText(f.fresh, f.older, this.changed, true) };
  }
}
