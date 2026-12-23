import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * What Fry did on the screen, step by step (Phase 15 §6): one file a day, on this computer only,
 * gone after 30 days. Fry never fills or reads a password field or a hidden app, so neither is in it.
 */
export interface JournalEntry {
  at: number;
  app: string;
  window?: string;
  do: string;
  role?: string;
  name?: string;
  before?: string;
  after?: string;
  /** What went wrong; unset when it worked. */
  failed?: string;
}

const DAYS = 30;
const TEXT = 500;
const FILE = /^journal-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export class Journal {
  private cleaned = false;

  constructor(
    private readonly dir: string,
    /** Takes out what looks like a secret. */
    private readonly redact: (text: string) => string = (t) => t,
    private readonly now: () => Date = () => new Date(),
  ) {}

  add(entry: Omit<JournalEntry, "at">): void {
    const cut = (t: string | undefined) => (t === undefined ? undefined : this.redact(t.length > TEXT ? `${t.slice(0, TEXT)}…` : t));
    const now = this.now();
    const line: JournalEntry = { at: now.getTime(), ...entry };
    for (const key of ["name", "before", "after", "failed"] as const) if (line[key] !== undefined) line[key] = cut(line[key])!;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (!this.cleaned) this.clean(now);
      const file = join(this.dir, `journal-${day(now)}.jsonl`);
      const fresh = !existsSync(file);
      appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      if (fresh) chmodSync(file, 0o600);
    } catch {
      // A full disk does not stop the work.
    }
  }

  private clean(now: Date): void {
    this.cleaned = true;
    const oldest = day(new Date(now.getTime() - DAYS * 86_400_000));
    for (const f of readdirSync(this.dir)) {
      const at = FILE.exec(f)?.[1];
      if (at && at < oldest) rmSync(join(this.dir, f), { force: true });
    }
  }

  /** The latest entries, oldest first. */
  read(most = 40): JournalEntry[] {
    let files: string[];
    try {
      files = readdirSync(this.dir).filter((f) => FILE.test(f)).sort().reverse();
    } catch {
      return [];
    }
    const out: JournalEntry[] = [];
    for (const f of files) {
      const lines = readFileSync(join(this.dir, f), "utf8").split("\n").filter(Boolean);
      for (const l of lines.reverse()) {
        try {
          out.push(JSON.parse(l) as JournalEntry);
        } catch {
          // A line cut off by a crash.
        }
        if (out.length >= most) return out.reverse();
      }
    }
    return out.reverse();
  }

  /** Delete everything. Returns how many days there were. */
  clear(): number {
    if (!existsSync(this.dir)) return 0;
    const files = readdirSync(this.dir).filter((f) => FILE.test(f));
    for (const f of files) rmSync(join(this.dir, f), { force: true });
    return files.length;
  }
}

const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** One entry as a line for the terminal. */
export function journalLine(e: JournalEntry): string {
  const at = new Date(e.at);
  const time = `${day(at)} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}:${String(at.getSeconds()).padStart(2, "0")}`;
  const q = (t: string) => JSON.stringify(t.length > 60 ? `${t.slice(0, 60)}…` : t);
  const change = e.before !== undefined && e.after !== undefined ? `: ${q(e.before)} → ${q(e.after)}` : e.after !== undefined ? `: ${q(e.after)}` : "";
  return `${time}  ${e.app}  ${e.do}${e.role ? ` ${e.role}` : ""}${e.name ? ` "${e.name}"` : ""}${change}${e.failed ? `  (failed: ${e.failed})` : ""}`;
}
