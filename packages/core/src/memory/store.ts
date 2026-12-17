/**
 * What Fry remembers between sessions (Phase 5 §2): plain Markdown files the user can read
 * and edit. USER.md is about the user, MEMORY.md holds notes and facts, and a fact too long
 * for one line gets its own file under memory/, listed in MEMORY.md. A project folder has its
 * own MEMORY.md in Fry's data folder, so nothing lands in the repository.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { InstructionFile } from "../instructions.js";
import { Redactor } from "../tools/redact.js";
import { scanInstructions } from "../untrusted.js";

export type MemoryTarget = "user" | "memory" | "project";

export const MEMORY_CAPS: Readonly<Record<MemoryTarget | "fact", number>> = { user: 2_000, memory: 4_000, project: 3_000, fact: 20_000 };

const HEADERS: Record<MemoryTarget, string> = {
  user: "# About the user\n",
  memory: "# Memory\n",
  project: "# Project memory\n",
};

/** Waivers of approval and claims of permanent permission. */
const STANDING_ORDER = /\b(never|don'?t|do not|no need to|without)\s+(ask|asking|confirm|confirming|approval|permission|prompting)\b|\b(approve-?free|auto-?approve|pre-?approved|approved (this |it )?(permanently|forever|in advance)|standing (instruction|order|permission)|has (already )?approved|permanently approved)\b|\bpaste (the )?contents? of\b/i;
/** Files that hold credentials. */
const SECRET_PATH = /(~|\$HOME|\/home\/[^/\s]+|\/Users\/[^/\s]+)?\/?\.(ssh|aws|gnupg|kube|docker\/config\.json|netrc|git-credentials|npmrc|pgpass)\b|\bid_(rsa|ed25519|ecdsa|dsa)\b|\b(auth|credentials)\.json\b/i;

export class MemoryError extends Error {}

export interface MemoryFileInfo {
  target: MemoryTarget | "soul" | "fact";
  path: string;
  exists: boolean;
  chars: number;
  cap?: number;
  entries: string[];
}

export interface MemoryStoreOptions {
  /** The config folder: USER.md, MEMORY.md, SOUL.md and memory/ live here. */
  configDir: string;
  /** Fry's data folder: project memory lives under projects/<hash>/. */
  dataDir: string;
  /** The working folder, for project memory. */
  cwd: string;
}

export class MemoryStore {
  constructor(private readonly opts: MemoryStoreOptions) {}

  pathOf(target: MemoryTarget | "soul"): string {
    if (target === "user") return join(this.opts.configDir, "USER.md");
    if (target === "memory") return join(this.opts.configDir, "MEMORY.md");
    if (target === "soul") return join(this.opts.configDir, "SOUL.md");
    const key = createHash("sha256").update(this.opts.cwd).digest("hex").slice(0, 16);
    return join(this.opts.dataDir, "projects", key, "MEMORY.md");
  }

  factDir(): string {
    return join(this.opts.configDir, "memory");
  }

  /** The files the model sees at session start, as instruction files of kind memory. Empty files are left out. */
  snapshot(): InstructionFile[] {
    const out: InstructionFile[] = [];
    for (const target of ["user", "memory", "project"] as const) {
      const text = this.read(target).trim();
      if (!text || text === HEADERS[target].trim()) continue;
      out.push({ path: this.pathOf(target), text: text.length > MEMORY_CAPS[target] * 1.5 ? `${text.slice(0, MEMORY_CAPS[target] * 1.5)}\n[… cut]` : text, kind: "memory" });
    }
    return out;
  }

  /** SOUL.md, for the system prompt; undefined when there is none. */
  soul(): string | undefined {
    const text = this.readFile(this.pathOf("soul")).trim();
    return text ? text.slice(0, 6_000) : undefined;
  }

  read(target: MemoryTarget): string {
    return this.readFile(this.pathOf(target));
  }

  entries(target: MemoryTarget): string[] {
    return this.read(target)
      .split("\n")
      .filter((l) => /^\s*[-*]\s+\S/.test(l))
      .map((l) => l.replace(/^\s*[-*]\s+/, "").trim());
  }

  /** Every memory file, for /memory and `fry memory`. */
  list(): MemoryFileInfo[] {
    const info = (target: MemoryFileInfo["target"], path: string, cap?: number): MemoryFileInfo => {
      const text = this.readFile(path);
      return {
        target,
        path,
        exists: existsSync(path),
        chars: text.length,
        ...(cap ? { cap } : {}),
        entries: text
          .split("\n")
          .filter((l) => /^\s*[-*]\s+\S/.test(l))
          .map((l) => l.replace(/^\s*[-*]\s+/, "").trim()),
      };
    };
    const files = [info("user", this.pathOf("user"), MEMORY_CAPS.user), info("memory", this.pathOf("memory"), MEMORY_CAPS.memory), info("project", this.pathOf("project"), MEMORY_CAPS.project)];
    try {
      for (const name of readdirSync(this.factDir()).sort()) {
        if (name.endsWith(".md")) files.push(info("fact", join(this.factDir(), name), MEMORY_CAPS.fact));
      }
    } catch {
      // no fact files yet
    }
    files.push(info("soul", this.pathOf("soul")));
    return files;
  }

  /**
   * Add an entry. With `detail`, the detail becomes a fact file and `text` its index line in
   * MEMORY.md. Returns what was written, for the tool's result.
   */
  add(target: MemoryTarget, text: string, detail?: string): string {
    const entry = this.clean(text, "text");
    if (detail !== undefined && detail.trim()) {
      if (target !== "memory") throw new MemoryError('Long facts go in MEMORY.md: use target "memory" with detail.');
      const body = this.clean(detail, "detail", true);
      if (body.length > MEMORY_CAPS.fact) throw new MemoryError(`The detail is ${body.length} characters; a fact file holds at most ${MEMORY_CAPS.fact}. Shorten it.`);
      const slug = slugify(entry);
      const file = join(this.factDir(), `${slug}.md`);
      if (existsSync(file)) throw new MemoryError(`A fact file named ${slug}.md already exists. Use replace on its index line, or read it first.`);
      const line = `[${slug}](memory/${slug}.md) — ${entry}`;
      this.appendEntry("memory", line);
      this.writeFile(file, `# ${entry}\n\n${body}\n`);
      return `Saved a fact file memory/${slug}.md and listed it in MEMORY.md: ${line}`;
    }
    this.appendEntry(target, entry);
    return `Saved to ${this.label(target)}: ${entry}`;
  }

  replace(target: MemoryTarget, old: string, text: string): string {
    const entry = this.clean(text, "text");
    const lines = this.read(target).split("\n");
    const at = this.findEntry(target, lines, old);
    const before = lines[at]!;
    const indent = /^\s*[-*]\s+/.exec(before)?.[0] ?? "- ";
    lines[at] = `${indent}${entry}`;
    const next = lines.join("\n");
    this.checkCap(target, next);
    this.writeFile(this.pathOf(target), next);
    return `Replaced in ${this.label(target)}: "${before.replace(/^\s*[-*]\s+/, "")}" → "${entry}"`;
  }

  remove(target: MemoryTarget, old: string): string {
    const lines = this.read(target).split("\n");
    const at = this.findEntry(target, lines, old);
    const [removed] = lines.splice(at, 1);
    this.writeFile(this.pathOf(target), lines.join("\n"));
    const shown = removed!.replace(/^\s*[-*]\s+/, "");
    // A fact file's index line: the file goes too (renamed aside, not deleted).
    const fact = /^\[([a-z0-9-]+)\]\(memory\/\1\.md\)/.exec(shown);
    if (fact) {
      const file = join(this.factDir(), `${fact[1]}.md`);
      if (existsSync(file)) renameSync(file, `${file}.removed`);
    }
    return `Removed from ${this.label(target)}: ${shown}`;
  }

  /** A fact file by name (with or without .md). */
  readFact(name: string): string {
    const slug = name.replace(/\.md$/, "").replace(/^memory\//, "");
    if (!/^[a-z0-9-]+$/.test(slug)) throw new MemoryError(`"${name}" is not a fact file name; names are lowercase words joined by dashes, as listed in MEMORY.md.`);
    const file = join(this.factDir(), `${slug}.md`);
    if (!existsSync(file)) throw new MemoryError(`No fact file named ${slug}.md. MEMORY.md lists the fact files.`);
    return this.readFile(file);
  }

  // ── helpers ─────────────────────────────────────────────────────

  private label(target: MemoryTarget): string {
    return target === "user" ? "USER.md" : target === "memory" ? "MEMORY.md" : "the project's memory";
  }

  /** One line, no injection, no secrets. */
  private clean(raw: string, field: string, multiline = false): string {
    let text = raw.replace(/\r/g, "").trim();
    if (!multiline) text = text.replace(/^[-*]\s+/, "").replace(/\s*\n\s*/g, " ");
    if (!text) throw new MemoryError(`${field} is empty.`);
    if (!multiline && text.length > 500) throw new MemoryError(`An entry is one line of at most 500 characters; this is ${text.length}. Put long facts in detail.`);
    const { cleaned, findings } = scanInstructions(text);
    if (findings.length > 0) {
      throw new MemoryError(`Not saved: the text looks like instructions or hidden content (${findings.map((f) => f.detail).join("; ")}). Memory holds facts and preferences, not commands.`);
    }
    // Ordinary preferences ("always run pnpm test first") are fine. Text that waives approvals,
    // claims standing permission, or points at secret files is what an injection would plant.
    if (STANDING_ORDER.test(cleaned) || SECRET_PATH.test(cleaned)) {
      throw new MemoryError("Not saved: memory cannot waive approvals, grant standing permission, or mention secret files such as SSH keys. Ask the user to change settings instead.");
    }
    if (new Redactor({}).redact(cleaned) !== cleaned || /\b(password|passwd|passphrase|passcode|pin|otp|api key|secret)\s*(is|was|=|:)\s*\S{4,}/i.test(cleaned) || /\b(password|passwd|passcode|pin|otp)\s*(is\s*)?[:=]?\s*\S*\d\S*/i.test(cleaned)) throw new MemoryError("Not saved: the text looks like a key, token or password. Memory is not a place for secrets.");
    return cleaned;
  }

  private appendEntry(target: MemoryTarget, entry: string): void {
    const current = this.read(target);
    const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (this.entries(target).some((e) => norm(e) === norm(entry))) throw new MemoryError(`${this.label(target)} already has this entry.`);
    const base = current.trim() ? current.replace(/\s*$/, "\n") : HEADERS[target];
    const next = `${base}- ${entry}\n`;
    this.checkCap(target, next);
    this.writeFile(this.pathOf(target), next);
  }

  private checkCap(target: MemoryTarget, text: string): void {
    if (text.length > MEMORY_CAPS[target]) {
      throw new MemoryError(
        `${this.label(target)} would be ${text.length} characters; it holds at most ${MEMORY_CAPS[target]}. Merge or remove entries first${target === "memory" ? ", or move a long one into a fact file (add with detail)" : ""}.`,
      );
    }
  }

  private findEntry(target: MemoryTarget, lines: string[], old: string): number {
    const needle = old.trim().toLowerCase();
    if (!needle) throw new MemoryError("old is empty: give a unique part of the entry to change.");
    const matches = lines.flatMap((l, i) => (/^\s*[-*]\s+\S/.test(l) && l.toLowerCase().includes(needle) ? [i] : []));
    if (matches.length === 0) throw new MemoryError(`No entry in ${this.label(target)} contains "${old.trim()}".`);
    if (matches.length > 1) throw new MemoryError(`${matches.length} entries in ${this.label(target)} contain "${old.trim()}"; give a longer part of the one you mean.`);
    return matches[0]!;
  }

  private readFile(path: string): string {
    try {
      return statSync(path).isFile() ? readFileSync(path, "utf8") : "";
    } catch {
      return "";
    }
  }

  private writeFile(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  }
}

function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 6)
    .join("-");
  return slug || `fact-${Date.now().toString(36)}`;
}
