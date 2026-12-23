import { createHash } from "node:crypto";

/**
 * Notices work that goes round in circles (Phase 12 §8): the same error three times, the same
 * two edits back and forth, or many steps with nothing gained.
 */

export type StuckReason = "same-error" | "back-and-forth" | "no-progress";

export interface Stuck {
  reason: StuckReason;
  /** One line for the user and the model. */
  text: string;
}

const SAME_ERROR = 3;
const IDLE_STEPS = 10;

/** The line of a failed command that names the problem, without what changes from run to run. */
export function errorKey(output: string): string | undefined {
  const lines = output
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^at |^\[exit code|^Node\.js v|^\(no output\)$/.test(l));
  const line = lines.find((l) => /(^|\s)([A-Z]\w*(Error|Exception)|error(\[\w+\]| TS\d+)?|FAIL(ED)?|fatal|panic)\b ?:?/.test(l) && l.length > 8) ?? lines.at(-1);
  if (!line) return undefined;
  return line
    .replace(/(?:[A-Za-z]:)?(?:[\w.@-]*[\\/])+[\w.@-]+/g, "<path>")
    .replace(/0x[0-9a-f]+/gi, "<n>")
    .replace(/\d+(\.\d+)?/g, "<n>")
    .slice(0, 200);
}

export class StuckWatch {
  private errors = new Map<string, number>();
  private versions = new Map<string, string[]>();
  private read = new Set<string>();
  private idle = 0;
  private gained = false;
  private readonly seen = new Set<string>();
  /** What was tried, newest last. */
  readonly tried: string[] = [];

  begin(): void {
    this.errors.clear();
    this.versions.clear();
    this.read.clear();
    this.idle = 0;
    this.gained = false;
    this.seen.clear();
    this.tried.length = 0;
  }

  /** A command ended. A failure is counted by its error; a passing check is progress. */
  command(command: string, output: string, failed: boolean, passedCheck: boolean): Stuck | undefined {
    this.note(`$ ${command.replace(/\s+/g, " ").slice(0, 80)}${failed ? " → failed" : ""}`);
    // Looking around in the shell is looking too.
    if (!failed) this.looked(`$ ${command}`);
    if (passedCheck) {
      this.gained = true;
      this.errors.clear();
    }
    if (!failed) return undefined;
    const key = errorKey(output);
    if (!key) return undefined;
    const n = (this.errors.get(key) ?? 0) + 1;
    this.errors.set(key, n);
    if (n < SAME_ERROR) return undefined;
    this.errors.set(key, 0);
    return { reason: "same-error", text: `the same error came ${SAME_ERROR} times: ${key.slice(0, 120)}` };
  }

  /** A file has this text now. Seeing A, B, A, B means two edits undo each other. */
  edited(path: string, text: string): Stuck | undefined {
    this.gained = true;
    this.note(`edit ${path}`);
    const hash = createHash("sha1").update(text).digest("base64");
    const v = [...(this.versions.get(path) ?? []), hash].slice(-6);
    this.versions.set(path, v);
    const [a, b, c, d] = v.slice(-4);
    if (v.length < 4 || a !== c || b !== d || a === b) return undefined;
    this.versions.set(path, []);
    return { reason: "back-and-forth", text: `${path} was changed back and forth between the same two versions` };
  }

  /** Something was looked at; the first time counts as progress. */
  looked(what: string): void {
    if (this.read.has(what)) return;
    this.read.add(what);
    this.gained = true;
  }

  /** A step of the model is over. */
  step(): Stuck | undefined {
    this.idle = this.gained ? 0 : this.idle + 1;
    this.gained = false;
    if (this.idle < IDLE_STEPS) return undefined;
    this.idle = 0;
    return { reason: "no-progress", text: `${IDLE_STEPS} steps without a new file read, a change or a passing check` };
  }

  private note(what: string): void {
    if (this.tried.at(-1) !== what) this.tried.push(what);
    if (this.tried.length > 8) this.tried.shift();
  }
}

/** What the model reads the first time it goes round in circles, and the second, when there is an oracle. */
export function stuckNote(stuck: Stuck, tried: readonly string[], oracle: boolean): string {
  const list = tried.slice(-6).map((t) => `- ${t}`).join("\n");
  return oracle
    ? `[Fry: still stuck: ${stuck.text}. Ask the oracle agent with the task tool now: give it the goal, the exact error, the files involved and what was tried. Then follow its advice.]`
    : `[Fry: you are going in circles: ${stuck.text}. What you tried last:\n${list}\nStop and think of a cause you have not looked at. Check that assumption with one small command before you change anything else.]`;
}
