import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { diffLines } from "../tools/diff.js";
import { nativePath, onWindows } from "../windows.js";
import { type CheckKind, checkOutcomes, isCodeFile, isTestFile } from "./checks.js";
import type { ProjectFacts } from "./project.js";

const real = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

/**
 * The record of evidence for one turn (Phase 12 §5): which files changed, which checks ran
 * after the last change, and how they ended. Kept by code; the model has no say in it.
 */

export interface ProofFile {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
}

export interface ProofCheck {
  kind: CheckKind;
  command: string;
  ok?: boolean;
  passed?: number;
  failed?: number;
  target?: string;
  /** Code changed after it ran, so it says nothing about the result. */
  stale?: boolean;
  by: "model" | "fry";
}

/**
 * - checked: a check passed after the last change, and none failed
 * - failed: one failed after the last change
 * - stale: checks passed, then code changed again
 * - unclear: checks ran, but their output does not say how they ended
 * - unchecked: nothing ran, though the project has checks
 * - no-checks: nothing ran, and the project has none
 * - no-code: no code changed
 */
export type Verdict = "checked" | "failed" | "stale" | "unclear" | "unchecked" | "no-checks" | "no-code";

export interface TurnProof {
  verdict: Verdict;
  files: ProofFile[];
  added: number;
  removed: number;
  /** The last run of each different command. */
  checks: ProofCheck[];
  /** Tests that were taken out, skipped or made to expect less. */
  weakened?: { path: string; what: string }[];
  /** Problems the quick checks found that were not there before the turn. */
  problems?: number;
  /** Fry sent the work back this many times. */
  sentBack?: number;
}

/** Where the state before the turn comes from, when there are checkpoints. */
export interface Before {
  /** What changed since the turn began, shell commands included. */
  changes(): Promise<ProofFile[] | undefined>;
  /** A file as it was when the turn began. */
  text(path: string): Promise<string | undefined>;
}

/** More than this many bytes are not compared line by line. */
const MAX_TEXT = 2_000_000;

/** The changed files with what was in them, at one moment. A file that is not there has no text. */
export type Mark = ReadonlyMap<string, string>;

const GONE = "gone";

export class Evidence {
  /** Files changed by tools Fry ran or was told of, with their text before (undefined: new). */
  private readonly touched = new Map<string, string | undefined>();
  private readonly ran: { check: ProofCheck; part: boolean; scope: string; mark: Mark }[] = [];
  /** What Fry's formatter made of a file: such a change needs no new check. */
  private readonly formatted = new Map<string, string>();
  sentBack = 0;
  problems = 0;

  constructor(private readonly root: string, private readonly before?: Before) {}

  private rel(path: string): string {
    const r = path.startsWith(this.root) ? relative(this.root, path) : path;
    return r.split(sep).join("/");
  }

  /** Call before a tool changes a file. */
  willChange(path: string): void {
    const rel = this.rel(path);
    if (this.touched.has(rel) || this.pending.has(rel)) return;
    this.pending.set(rel, textOf(join(this.root, rel)));
  }
  private readonly pending = new Map<string, string | undefined>();

  /** Call after it did. */
  changed(path: string): void {
    const rel = this.rel(path);
    if (!this.touched.has(rel)) this.touched.set(rel, this.pending.get(rel));
  }

  private hash(rel: string): string {
    try {
      return createHash("sha1").update(readFileSync(join(this.root, rel))).digest("base64");
    } catch {
      return GONE;
    }
  }

  /** The tools' changes as they are now. Cheap; for noticing that something moved. */
  print(): string {
    return [...this.touched.keys()].filter(isCodeFile).map((p) => `${p}:${this.hash(p)}`).join("\n");
  }

  /** What the code is now, shell changes included. Take it as a check starts: that is what the check proves. */
  async mark(): Promise<Mark> {
    const files = [...(await this.files()).map((f) => f.path), ...this.touched.keys()];
    return new Map(files.filter(isCodeFile).map((p) => [p, this.hash(p)]));
  }

  /** Whether the code is still what it was at `mark`. */
  private same(mark: Mark, code: readonly string[]): boolean {
    for (const path of new Set([...code, ...mark.keys()])) {
      const then = mark.get(path);
      const now = this.hash(path);
      if (then === undefined) return false;
      if (then !== now && this.formatted.get(`${path}\n${then}`) !== now) return false;
    }
    return true;
  }

  /** Run the formatter; what it does to a file changes no check's word on it. */
  async format(paths: readonly string[], run: () => Promise<unknown>): Promise<void> {
    const before = paths.map((p) => this.hash(p));
    await run();
    paths.forEach((p, i) => this.formatted.set(`${p}\n${before[i]!}`, this.hash(p)));
  }

  /**
   * A command ended. `mark`: the code as it started; `after`: as it is now, for a line that changed
   * code itself and then checked it. Returns what it proved.
   */
  command(command: string, output: string, exitCode: number | null, by: "model" | "fry", mark: Mark, after: Mark = mark): ProofCheck[] {
    const inside = (path: string) => this.scope(path) !== undefined;
    const checks = checkOutcomes(command, output, exitCode, inside).flatMap(({ part, scope: said, on, ...o }) => {
      const scope = this.scope(said);
      // Run on a copy somewhere else, often one broken on purpose to try a test: it says nothing about this code.
      return scope === undefined || on === "between" ? [] : [{ check: { ...o, command, by }, part: part === true, scope, mark: on === "after" ? after : mark }];
    });
    this.ran.push(...checks);
    return checks.map((c) => c.check);
  }

  /** A check of Fry's own, judged by what it found, not by its exit code. */
  checked(kind: CheckKind, command: string, ok: boolean, mark: Mark, by: ProofCheck["by"] = "fry"): void {
    this.ran.push({ check: { kind, command, ok, by }, part: false, scope: "", mark });
  }

  /** The folder a check ran in, within the project; "" is all of it. Undefined when it is somewhere else. */
  private scope(said: string | undefined): string | undefined {
    if (!said || /^\$\{?PWD\b|^\$\(git rev-parse/.test(said)) return "";
    if (/^[~$]/.test(said)) return undefined;
    const root = real(this.root);
    const rel = relative(root, real(resolve(root, onWindows ? nativePath(said) : said))).split(sep).join("/");
    // A folder above holds the project too.
    if (/^(\.\.\/?)+$/.test(rel)) return "";
    return rel.startsWith("../") || isAbsolute(rel) ? undefined : rel;
  }

  /** Whether what these checks ran on is still the code. */
  async standing(checks: readonly ProofCheck[]): Promise<boolean> {
    for (const r of this.ran) if (checks.includes(r.check) && !(await this.unchanged(r.mark))) return false;
    return true;
  }

  /** Whether the code is as it was when a command started, so that a pass speaks for what is there now. */
  async unchanged(mark: Mark): Promise<boolean> {
    return this.same(mark, (await this.files()).map((f) => f.path).filter(isCodeFile));
  }

  get codeTouched(): boolean {
    return [...this.touched.keys()].some(isCodeFile);
  }
  get paths(): string[] {
    return [...this.touched.keys()];
  }

  private async files(): Promise<ProofFile[]> {
    const known = await this.before?.changes().catch(() => undefined);
    if (known) return known;
    const out: ProofFile[] = [];
    for (const [path, old] of this.touched) {
      const now = textOf(join(this.root, path));
      if (now === old) continue;
      const d = diffLines(old ?? "", now ?? "");
      out.push({ path, status: old === undefined ? "added" : now === undefined ? "deleted" : "modified", added: d.added, removed: d.removed });
    }
    return out;
  }

  private async old(path: string): Promise<string | undefined> {
    return this.touched.get(path) ?? (await this.before?.text(path).catch(() => undefined));
  }

  async proof(facts: ProjectFacts): Promise<TurnProof> {
    const files = await this.files();
    const code = files.filter((f) => isCodeFile(f.path));
    const paths = code.map((f) => f.path);
    const judged = this.ran.map((r) => {
      const stale = code.length > 0 && !this.same(r.mark, paths);
      return { ...r, check: stale ? { ...r.check, stale } : r.check };
    });
    // A later pass takes back an earlier failure of the same code when it covers it: the same
    // command, or the whole suite in the same place.
    const standing = judged.filter(({ check: c, scope }, i) => {
      if (c.ok !== false || c.stale) return true;
      const size = (c.passed ?? 0) + (c.failed ?? 0);
      return !judged.slice(i + 1).some((l) => l.check.kind === c.kind && l.check.ok && !l.check.stale && (l.check.command === c.command || (!l.part && l.scope === scope && (l.check.passed ?? size) >= size)));
    });
    const checks = [...new Map(standing.map(({ check: c }) => [`${c.kind}\u0000${c.command}`, c])).values()];
    const weakened: { path: string; what: string }[] = [];
    for (const f of files) {
      if (!isTestFile(f.path) || f.status === "added") continue;
      const old = await this.old(f.path);
      const what = old === undefined ? undefined : weakening(old, f.status === "deleted" ? "" : (textOf(join(this.root, f.path)) ?? ""));
      if (what) weakened.push({ path: f.path, what: f.status === "deleted" ? "deleted" : what });
    }
    return {
      verdict: verdictOf(code.length > 0, checks, facts),
      files,
      added: files.reduce((n, f) => n + f.added, 0),
      removed: files.reduce((n, f) => n + f.removed, 0),
      checks,
      ...(weakened.length > 0 ? { weakened } : {}),
      ...(this.problems > 0 ? { problems: this.problems } : {}),
      ...(this.sentBack > 0 ? { sentBack: this.sentBack } : {}),
    };
  }
}

function verdictOf(codeChanged: boolean, checks: readonly ProofCheck[], facts: ProjectFacts): Verdict {
  if (!codeChanged) return "no-code";
  const fresh = checks.filter((c) => !c.stale);
  if (fresh.some((c) => c.ok === false && c.kind !== "run")) return "failed";
  const passed = fresh.filter((c) => c.ok);
  // With tests in the project, running a script or the type checker alone does not show that it works.
  const enough = facts.test ? passed.some((c) => c.kind === "tests") : passed.some((c) => c.kind !== "syntax");
  if (enough) return "checked";
  if (fresh.some((c) => c.ok === undefined && (c.kind === "tests" || !facts.test))) return "unclear";
  if (checks.some((c) => c.stale && c.ok && (c.kind === "tests" || !facts.test))) return "stale";
  return facts.test || facts.types || facts.lint || facts.build ? "unchecked" : "no-checks";
}

const count = (text: string, re: RegExp) => [...text.matchAll(re)].length;
const TESTS = /^\s*(?:x?(?:it|test|specify)(?:\.(?:skip|only|todo|failing|concurrent))?(?:\.each\b[^(]*(?:\([^)]*\))?)?\s*\(|(?:async\s+)?def test_|func Test|#\[(?:tokio::)?test\])/gm;
const SKIPS = /\b(?:it|test|describe|suite)\.(?:skip|todo|failing)\b|\bx(?:it|describe|test)\s*\(|\{\s*(?:skip|todo)\s*:|@pytest\.mark\.(?:skip|xfail)|@unittest\.skip|\bt\.Skip|#\[ignore/g;
const ASSERTS = /\bexpect\s*\(|\bassert[\w.]*\s*[(!]|^\s*assert\s|\bt\.(?:Error|Fatal)|\.should\b/gm;
const LOOSE = /\.(?:toBeTruthy|toBeDefined|toBeFalsy)\(|expect\.any(?:thing)?\(|assert\.ok\(\s*true|\bassert True\b|expect\(true\)/g;

/** How a test file came to check less than before. Undefined when it did not. */
export function weakening(before: string, after: string): string | undefined {
  const tests = count(before, TESTS) - count(after, TESTS);
  if (tests > 0) return `${tests} test${tests === 1 ? "" : "s"} removed`;
  const skips = count(after, SKIPS) - count(before, SKIPS);
  if (skips > 0) return `${skips} test${skips === 1 ? "" : "s"} skipped`;
  const asserts = count(before, ASSERTS) - count(after, ASSERTS);
  if (asserts > 0) return `${asserts} assertion${asserts === 1 ? "" : "s"} removed`;
  if (count(after, LOOSE) > count(before, LOOSE)) return "an assertion made looser";
  return undefined;
}

/** Sentences about how things were, or about code that is gone, say nothing about the result. */
const PAST = /\b(?:original|old|previous|earlier|unfixed)\s+(?:\w+\s+)?(?:code|version|implementation|behaviou?r|file|it)\b|\bbefore\b|\bused to\b|\bpreviously\b|\bwithout (?:the|my|this) (?:fix|change)\b|\breproduc|\bno longer\b|\bon main\b/i;

const sentences = (reply: string) => reply.replace(/```[\s\S]*?```|`[^`]*`/g, " it ").split(/(?<=[.!?:;])\s+|\n+/).filter((s) => s.trim() && !PAST.test(s));

const FAILING = /\b(?:tests?|checks?|suites?|builds?|type-?check\w*|lint)\b[^.]{0,30}\b(?:fails?|failing|broken)\b|\b(?:could not|couldn't|cannot|can't|was unable to|unable to|did not manage to|didn't manage to)\s+(?:\w+\s+)?(?:finish|complete|fix|solve|implement)\b|\b(?:is|are|isn't|aren't)\s+(?:still\s+)?(?:(?:not\s+)?(?:yet\s+)?(?:finished|complete|working|fixed|solved|implemented)\s+yet|not\s+(?:yet\s+)?(?:finished|complete|working|fixed|solved|implemented)|incomplete|unfinished|broken)\b/i;

const UNCHECKED = /\b(?:could not|couldn't|cannot|can't|did not|didn't|was unable to|unable to|have not|haven't)\s+(?:be\s+)?(?:\w+\s+)?(?:run|ran|test|tested|verify|verified|check|checked|execute|executed)\s+(?:any |the |these |those |my |it\b|this\b|them\b|anything)?\s*(?:tests?\b|suite\b|checks?\b|changes?\b|fix\b|code\b|build\b|result|\.|$|because|since|here)(?!\s+(?:on|against|with|in|at)\s+(?:your|a real|real|production))|\b(?:this|it|change|changes|fix)\b[^.]{0,15}\b(?:untested|unverified|not (?:been )?(?:tested|verified))\b/i;

/** Whether a reply says plainly that something does not work or is not finished. */
export function admitsFailure(reply: string): boolean {
  return sentences(reply).some((s) => !/\b(?:no|0|zero|without)\b[^.]{0,15}\bfail/i.test(s) && FAILING.test(s));
}

/** Whether a reply says plainly that the change was not tried. "I did not check your server" is not that. */
export function admitsUnchecked(reply: string): boolean {
  return sentences(reply).some((s) => UNCHECKED.test(s));
}

const NAMES: Record<CheckKind, string> = { tests: "tests", types: "types", lint: "lint", build: "build", syntax: "syntax", run: "a run of it" };

function checkName(c: ProofCheck): string {
  if (c.kind !== "tests") return NAMES[c.kind];
  const n = c.ok === false && c.failed ? c.failed : c.passed;
  return `${n ? `${n} test${n === 1 ? "" : "s"}` : "tests"}${c.target ? ` in ${c.target}` : ""}`;
}

/** The names of checks, each once: "14 tests in cart.test.ts, types". */
function names(checks: readonly ProofCheck[]): string {
  return [...new Set(checks.map(checkName))].join(", ");
}

export interface ProofLine {
  tone: "good" | "bad" | "warn" | "plain";
  text: string;
}

/** The line under a reply. Undefined when the turn changed no code: a note or a document needs no proof. */
export function proofLine(proof: TurnProof): ProofLine | undefined {
  if (proof.files.length === 0 || proof.verdict === "no-code") return undefined;
  const fresh = proof.checks.filter((c) => !c.stale);
  const passed = fresh.filter((c) => c.ok);
  const files = `${proof.files.length} file${proof.files.length === 1 ? "" : "s"}, +${proof.added} −${proof.removed}`;
  const weak = proof.weakened?.length ? ` · ⚠ tests changed: ${proof.weakened.map((w) => `${w.path} (${w.what})`).join(", ")}` : "";
  const say = (tone: ProofLine["tone"], text: string): ProofLine => ({ tone: weak && tone === "good" ? "warn" : tone, text: `${text} · ${files}${weak}` });
  switch (proof.verdict) {
    case "checked":
      return say("good", `✓ checked: ${names(passed)}`);
    case "failed":
      return say("bad", `✗ failing: ${names(fresh.filter((c) => c.ok === false && c.kind !== "run"))}`);
    case "stale":
      return say("warn", "! changed again after the last check");
    case "unclear":
      return say("warn", "! checks ran, but their output does not say how they ended");
    case "unchecked":
      return say("warn", passed.length > 0 ? `! tests not run, only ${names(passed)}` : "! not checked");
    case "no-checks":
      return say("plain", "not checked: Fry found no tests here");
  }
}

/** The faint line in the conversation when Fry sends work back. */
export function returnedLine(reason: "proof" | "problems" | "review" | "stuck"): string {
  return { proof: "Not checked yet, so Fry sent it back", problems: "New problems, so Fry sent it back", review: "A second look found problems", stuck: "Going in circles; Fry said so" }[reason];
}

/** `/receipt`: the whole record of the last turn that changed something. */
export function receiptText(proof: TurnProof | undefined): string {
  if (!proof) return "No turn in this session has changed a file yet.";
  const lines = [proofLine(proof)?.text.split(" · ")[0] ?? "No code changed.", "", "Files"];
  for (const f of proof.files.slice(0, 40)) lines.push(`  ${f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"} ${f.path}  +${f.added} −${f.removed}`);
  if (proof.files.length > 40) lines.push(`  … and ${proof.files.length - 40} more`);
  lines.push("", "Checks");
  if (proof.checks.length === 0) lines.push("  none ran");
  for (const c of proof.checks) {
    const how = c.ok === undefined ? "?" : c.ok ? "✓" : "✗";
    const counts = [c.passed !== undefined ? `${c.passed} passed` : "", c.failed ? `${c.failed} failed` : ""].filter(Boolean).join(", ");
    lines.push(`  ${how} ${c.command.replace(/\s+/g, " ").slice(0, 100)}${counts ? `  (${counts})` : ""}${c.stale ? "  — before the last change" : ""}${c.by === "fry" ? "  — run by Fry" : ""}`);
  }
  for (const w of proof.weakened ?? []) lines.push(`  ⚠ ${w.path}: ${w.what}`);
  if (proof.problems) lines.push(`  ✗ ${proof.problems} new problem${proof.problems === 1 ? "" : "s"} from the quick checks`);
  if (proof.sentBack) lines.push("", proof.sentBack === 1 ? "Fry sent the work back once." : `Fry sent the work back ${proof.sentBack} times.`);
  return lines.join("\n");
}

/** What the model is told when its work is not proven. Undefined when it may stop. */
export function sendBackText(proof: TurnProof, reply: string, facts: ProjectFacts, newProblems?: string): string | undefined {
  if (proof.verdict === "no-code" || proof.files.length === 0) return undefined;
  const failing = admitsFailure(reply);
  if (newProblems && !failing) return `Your changes added problems that were not there before:\n\n${newProblems}\n\nFix them, or say in your answer why they are right to leave.`;
  // The reply is for the user again afterwards, so it must stand on its own.
  const end = "Then give your final answer again in full: it is the only one the user reads.";
  const one = facts.testFile ? ` (one file: ${facts.testFile.replace("{file}", "<file>")})` : "";
  switch (proof.verdict) {
    case "failed": {
      if (failing) return undefined;
      const bad = proof.checks.filter((c) => c.ok === false && !c.stale && c.kind !== "run").map((c) => `\`${c.command}\``);
      return `${bad.join(" and ")} failed after your last change, and your answer does not say so. Fix the cause. If it has nothing to do with your change, say so and show why. ${end}`;
    }
    case "stale":
      return failing || admitsUnchecked(reply) ? undefined : `You changed code after the last check, so nothing shows that the result works. Run the check again. ${end}`;
    case "unclear":
      return undefined;
    case "unchecked": {
      if (failing || admitsUnchecked(reply)) return undefined;
      const how = facts.test ? `Run the tests for it: ${facts.test}${one}` : `Check it: ${facts.types ?? facts.lint ?? facts.build}`;
      return `Nothing shows yet that your change works. ${how}. Look at the request once more, too: does the change do every part of it? If the tests do not cover a part, try that part yourself. If it cannot be checked, say why. ${end}`;
    }
    default:
      return undefined;
  }
}

function textOf(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_TEXT) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
