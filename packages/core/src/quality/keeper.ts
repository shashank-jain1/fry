import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Usage } from "../provider.js";
import { checksIn, isCodeFile } from "./checks.js";
import { type CommandResult, QuickChecks } from "./problems.js";
import type { Profile } from "./profile.js";
import type { ProjectFacts } from "./project.js";
import { type Before, Evidence, type Mark, type ProofFile, sendBackText, type TurnProof } from "./proof.js";
import type { QualitySettings } from "./settings.js";
import { type Stuck, stuckNote, StuckWatch } from "./stuck.js";

/**
 * Watches one session's work (Phase 12): keeps the record of evidence, runs the quick checks,
 * notices circles, and says at the end of a turn whether the work may stop there. The session
 * tells it what happened; it decides nothing about permissions.
 */

/** Why work went back to the model. */
export type ReturnReason = "proof" | "problems" | "review" | "stuck";

export interface KeeperHost {
  root: string;
  settings: QualitySettings;
  facts(): ProjectFacts;
  profile(): Profile | undefined;
  /** Run a command under the usual approval and sandbox. Undefined when it may not run without asking. */
  run(command: string, signal: AbortSignal, seconds: number): Promise<CommandResult | undefined>;
  /** The state when the turn began; undefined without checkpoints. */
  before(): Before | undefined;
  /** The change as a patch, for the reviewer. */
  patch(): Promise<string | undefined>;
  /** Ask a reviewer with an empty context. Undefined when it could not. */
  review?(prompt: string, signal: AbortSignal): Promise<{ text: string; usage: Usage } | undefined>;
  hasOracle(): boolean;
  /** Ask the user how to go on; undefined when nobody can answer. */
  askUser?(question: string, options: string[], signal: AbortSignal): Promise<string | undefined>;
  /** Remember the files as they are now, as a good state, if `still` says afterwards that nothing moved meanwhile. */
  markGood(still: () => Promise<boolean>): Promise<void>;
  /** Put these files back to the last good state, and no others; says what happened. */
  backToGood?(paths: readonly string[]): Promise<string | undefined>;
}

const KEEP = "Keep trying";
const BACK = "Go back to the last state that passed its checks";
const STOP = "Stop and tell me what you found";

export class WorkKeeper {
  private evidence: Evidence;
  private readonly quick: QuickChecks;
  private readonly stuck = new StuckWatch();
  private request = "";
  private returned = 0;
  private reviewed = false;
  /** 0: not stuck yet in this turn; then a note, the oracle, a question. Each once. */
  private stuckLevel = 0;
  private on = false;
  /** The code as each running command found it. */
  private readonly marks = new Map<string, Promise<Mark>>();
  /** The tools' changes when the quick checks last looked. */
  private lookedAt = "";

  constructor(private readonly host: KeeperHost) {
    this.evidence = new Evidence(host.root);
    this.quick = new QuickChecks({
      root: host.root,
      facts: () => host.facts(),
      run: async (command, signal) => {
        const local = localCommand(command, host.root);
        return local ? host.run(local, signal, 60) : undefined;
      },
      mark: () => this.evidence.mark(),
      checked: (command, ok, mark) => this.evidence.checked(checksIn(command)[0]?.kind ?? "types", command, ok, mark),
    });
  }

  begin(request: string): void {
    this.on = true;
    this.request = request;
    this.returned = 0;
    this.reviewed = false;
    this.stuckLevel = 0;
    this.evidence = new Evidence(this.host.root, this.host.before());
    this.lookedAt = "";
    // A background command may outlive its turn; what it proves was about the turn before.
    this.marks.clear();
    this.stuck.begin();
    this.quick.begin();
  }

  /** A file is about to be changed by a tool. */
  async beforeChange(paths: readonly string[]): Promise<void> {
    if (!this.on) return;
    for (const p of paths) this.evidence.willChange(p);
    if (this.host.settings.checks && paths.some(isCodeFile)) await this.quick.beforeChange();
  }

  /** Files were changed. Returns a note for the model when the change only undoes the one before. */
  async changed(paths: readonly string[], signal: AbortSignal): Promise<string | undefined> {
    if (!this.on) return undefined;
    for (const p of paths) this.evidence.changed(p);
    this.lookAgain();
    if (!this.host.settings.stuck) return undefined;
    for (const p of paths) {
      const s = this.stuck.edited(p, textOf(p));
      if (s) return this.circles(s, signal);
    }
    return undefined;
  }

  /** Files were changed by a subagent, or by an agent with its own tools. */
  noteChange(paths: readonly string[]): void {
    if (!this.on) return;
    for (const p of paths) this.evidence.changed(p);
    this.lookAgain();
  }

  /** Before that change, so that what was there is known. */
  noteBefore(paths: readonly string[]): void {
    if (this.on) for (const p of paths) this.evidence.willChange(p);
  }

  /** Have the quick checks look at the changed code, when it is not what they last saw. */
  private lookAgain(): void {
    if (!this.host.settings.checks) return;
    const now = this.evidence.print();
    if (now === this.lookedAt) return;
    this.lookedAt = now;
    this.quick.changedFiles(this.evidence.paths.filter(isCodeFile));
  }

  /** Something was read or searched. */
  looked(what: string, path?: string): void {
    if (!this.on) return;
    if (this.host.settings.stuck) this.stuck.looked(what);
    // Reading code usually comes before changing it: a good time to see how things are.
    if (this.host.settings.checks && path && isCodeFile(path)) this.quick.prepare();
  }

  /** A command starts. What it proves is about the code as it is now, so wait for this before running it. */
  async commandStarts(id: string, command: string): Promise<void> {
    if (!this.on || this.marks.has(id) || checksIn(command).length === 0) return;
    const mark = this.evidence.mark();
    this.marks.set(id, mark);
    await mark.catch(() => {});
  }

  /** The page being built is about to be tried. */
  async pageOpens(id: string): Promise<void> {
    if (!this.on || !this.evidence.codeTouched) return;
    const mark = this.evidence.mark();
    this.marks.set(id, mark);
    await mark.catch(() => {});
  }

  /** It was tried: a run of the code, which says less than its tests do. */
  page(id: string, what: string, ok: boolean): void {
    const started = this.marks.get(id);
    this.marks.delete(id);
    void started?.then((mark) => this.evidence.checked("run", what, ok, mark, "model"), () => {});
  }

  /** It goes on in the background, and will end under another name. */
  commandMoved(id: string, to: string): void {
    const mark = this.marks.get(id);
    if (mark) this.marks.set(to, mark);
    this.marks.delete(id);
  }

  /** A command ended. Without `signal`, nobody waits for a note about it. */
  async command(id: string, command: string, output: string, exitCode: number | null, signal?: AbortSignal): Promise<string | undefined> {
    const started = this.marks.get(id);
    this.marks.delete(id);
    if (!this.on) return undefined;
    const mark = await started?.catch(() => undefined);
    const checks = mark ? this.evidence.command(command, output, exitCode, "model", mark, await this.evidence.mark().catch(() => mark)) : [];
    const passed = checks.some((c) => c.ok && c.kind !== "run" && c.kind !== "syntax") && checks.every((c) => c.ok !== false);
    if (passed && (await this.evidence.standing(checks))) {
      const saved = this.host.markGood(() => this.evidence.standing(checks)).catch(() => {});
      // The next step may change the files: where the user can be offered this state, it is saved first.
      if (this.host.settings.stuck) await saved;
    }
    // It may have changed files the checks looked at.
    this.lookAgain();
    if (!this.host.settings.stuck || !signal) return undefined;
    const s = this.stuck.command(command, output, exitCode !== 0 || checks.some((c) => c.ok === false), passed);
    return s ? this.circles(s, signal) : undefined;
  }

  /** A step of the model is over. */
  async step(signal: AbortSignal): Promise<string | undefined> {
    if (!this.on || !this.host.settings.stuck) return undefined;
    const s = this.stuck.step();
    return s ? this.circles(s, signal) : undefined;
  }

  /** A note is a help, never a reason for the work itself to fail. */
  private circles(s: Stuck, signal: AbortSignal): Promise<string | undefined> {
    return this.nextHelp(s, signal).catch(() => undefined);
  }

  private async nextHelp(s: Stuck, signal: AbortSignal): Promise<string | undefined> {
    this.stuckLevel++;
    if (this.stuckLevel === 1) return stuckNote(s, this.stuck.tried, false);
    if (this.stuckLevel === 2 && this.host.hasOracle()) return stuckNote(s, this.stuck.tried, true);
    if (this.stuckLevel > 3 || !this.host.askUser) return undefined;
    this.stuckLevel = 3;
    const options = [KEEP, ...(this.host.backToGood ? [BACK] : []), STOP];
    const answer = await this.host.askUser(`I seem to be stuck: ${s.text}. How should I go on?`, options, signal);
    if (!answer || answer === KEEP) return undefined;
    if (answer === STOP) return "[Fry: the user says: stop here. Change nothing more. Say what you found, what you tried and what is still wrong.]";
    if (answer === BACK) {
      const done = await this.host.backToGood?.(this.evidence.paths).catch(() => "going back did not work, and the files are as they were");
      this.lookAgain();
      return `[Fry: ${done ?? "there was no earlier good state to go back to"}. Read the files again before you change them, and try another way.]`;
    }
    return `[Fry: the user says: ${answer}]`;
  }

  /** New problems since the model last heard, waiting at most `waitMs` for a check that runs. */
  async news(waitMs: number): Promise<string | undefined> {
    return this.on && this.host.settings.checks ? this.quick.news(waitMs) : undefined;
  }

  /** The model wants to stop. What to send it back with, or undefined when it may. */
  async review(reply: string, signal: AbortSignal): Promise<{ reason: ReturnReason; text: string } | undefined> {
    if (!this.on || signal.aborted) return undefined;
    const { settings } = this.host;
    const limit = this.host.profile()?.sendBack ?? 1;
    // It asks the user something: the answer decides what comes next.
    if (/\?\s*$/.test(reply.trim())) return undefined;
    this.lookAgain();
    const problems = settings.checks ? await this.quick.left(10_000) : undefined;
    this.evidence.problems = problems?.count ?? 0;
    if ((settings.sendBack || problems) && this.returned < limit) {
      const proof = await this.evidence.proof(this.host.facts());
      const text = settings.sendBack ? sendBackText(proof, reply, this.host.facts(), problems?.text) : sendBackText({ ...proof, verdict: "no-checks" }, reply, this.host.facts(), problems?.text);
      if (text) return this.back(problems && text.includes(problems.text) ? "problems" : "proof", text);
    }
    if (settings.review && !this.reviewed && this.host.review) {
      const proof = await this.evidence.proof(this.host.facts());
      if (!large(proof.files, settings.review)) return undefined;
      this.reviewed = true;
      const patch = await this.host.patch().catch(() => undefined);
      if (!patch) return undefined;
      const found = await this.host.review(reviewPrompt(this.request, patch), signal);
      if (!found || signal.aborted || /^\W*no problems\b/i.test(found.text) || !found.text.trim()) return undefined;
      return this.back("review", `A reviewer who saw only the request and the diff reports:\n\n${found.text.trim().slice(0, 6000)}\n\nFor each: show that it really goes wrong, with a test or a command, then fix it. Leave out those you cannot show. Then give your final answer again in full: it is the only one the user reads.`);
    }
    return undefined;
  }

  private back(reason: ReturnReason, text: string): { reason: ReturnReason; text: string } {
    this.returned++;
    this.evidence.sentBack++;
    return { reason, text };
  }

  /** The turn is over: format what changed when asked to, and close the record. */
  async end(signal: AbortSignal): Promise<TurnProof | undefined> {
    if (!this.on) return undefined;
    this.on = false;
    this.quick.stop();
    if (!this.host.settings.proof) return undefined;
    const facts = this.host.facts();
    let proof = await this.evidence.proof(facts);
    if (proof.files.length === 0) return undefined;
    if (this.host.settings.format && facts.format && !signal.aborted) {
      const files = proof.files.filter((f) => f.status !== "deleted" && isCodeFile(f.path) && !facts.generated.some((g) => f.path.startsWith(`${g}/`)) && /^[\w./@+-]+$/.test(f.path) && !f.path.startsWith("-")).map((f) => f.path);
      const command = files.length > 0 ? localCommand(facts.format.replace("{files}", files.join(" ")), this.host.root) : undefined;
      if (command) {
        await this.evidence.format(files, () => this.host.run(command, signal, 20));
        proof = await this.evidence.proof(facts);
      }
    }
    return proof;
  }
}

/** Fry never fetches a program by itself: `npx x` runs only when the project has x. */
export function localCommand(command: string, root: string): string | undefined {
  const m = /^npx\s+(\S+)/.exec(command);
  if (!m) return command;
  if (!existsSync(join(root, "node_modules", ".bin", m[1]!))) return undefined;
  return command.replace(/^npx\s+/, "npx --no-install ");
}

const REVIEW_LINES = 150;
const REVIEW_FILES = 5;

function large(files: readonly ProofFile[], review: true | { lines?: number; files?: number }): boolean {
  const limits = review === true ? {} : review;
  const code = files.filter((f) => isCodeFile(f.path));
  return code.reduce((n, f) => n + f.added + f.removed, 0) > (limits.lines ?? REVIEW_LINES) || code.length > (limits.files ?? REVIEW_FILES);
}

export const REVIEWER_PROMPT = [
  "You review a change made by another agent. You see the request and the diff, not its reasoning. You cannot change files.",
  "Read the code around the change, and the callers of what it changed, before you judge.",
  "Report at most five problems that make the result wrong: a part of the request that is missing, a case that fails, a caller that breaks. For each give the file and line, the exact input or steps, what happens, and what should happen.",
  "Leave out style, naming, praise and anything you cannot give a failing case for. When nothing is wrong, answer exactly: No problems.",
].join("\n");

function reviewPrompt(request: string, patch: string): string {
  return `The user's request:\n<request>\n${request.slice(0, 8000)}\n</request>\n\nThe change:\n<diff>\n${patch}\n</diff>`;
}

function textOf(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
