import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { realish } from "./sandbox/policy.js";

/**
 * Which folders the user has said they trust. Kept in `trusted.json` in the config folder as
 * `{ "paths": [...] }`. Trusting a folder covers everything below it. The file is read on every
 * question, so a `fry trust` in another terminal is seen at once.
 */
export class TrustStore {
  readonly file: string;

  constructor(configDir: string) {
    this.file = join(configDir, "trusted.json");
  }

  /** True when the folder, or a folder above it, is listed. Symlinks are resolved first. */
  isTrusted(path: string): boolean {
    const trusted = new Set(this.list());
    let current = normalize(path);
    for (;;) {
      if (trusted.has(current)) return true;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }

  trust(path: string): void {
    const target = normalize(path);
    const paths = this.list();
    if (paths.includes(target)) return;
    this.save([...paths, target]);
  }

  /** Remove the folder from the list. False when it was not listed; a trusted parent still covers it. */
  untrust(path: string): boolean {
    const target = normalize(path);
    const paths = this.list();
    if (!paths.includes(target)) return false;
    this.save(paths.filter((p) => p !== target));
    return true;
  }

  /** The listed folders. A missing or damaged file means none. */
  list(): string[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      const paths = (parsed as { paths?: unknown } | null)?.paths;
      if (!Array.isArray(paths)) return [];
      return paths.filter((p): p is string => typeof p === "string" && isAbsolute(p));
    } catch {
      return [];
    }
  }

  /** Written whole to a temporary file and renamed into place, readable by the user only. */
  private save(paths: string[]): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify({ paths: [...paths].sort() }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temp, this.file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }
}

function normalize(path: string): string {
  return realish(resolve(path));
}

/**
 * Project files that start programs once a folder is trusted: hooks, MCP servers, script
 * workflows. A command or tool could rewrite one during a session (a sandboxed command can
 * write anywhere in the workspace), and the next session would run it unsandboxed.
 */
export function executableConfigFiles(root: string): string[] {
  const files = [".fry/settings.json", ".mcp.json", ".claude/settings.json", ".claude/settings.local.json"].map((f) => join(root, f));
  try {
    for (const name of readdirSync(join(root, ".fry", "workflows"))) if (/\.(mjs|js)$/.test(name)) files.push(join(root, ".fry", "workflows", name));
  } catch {
    // no workflows folder
  }
  return files;
}

function fileHash(path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * Watches a workspace's executable config during a session. Any such file that a session
 * changes or creates is recorded with its new hash; while the file still has exactly that
 * content it is not loaded, until the user runs `fry trust` again. An edit the user makes
 * afterwards changes the hash, so their own changes load as before.
 */
export class ConfigWatch {
  private readonly file: string;
  private before = new Map<string, string | undefined>();

  constructor(configDir: string, private readonly root: string) {
    this.file = join(configDir, "config-changes.json");
    this.snapshot();
  }

  snapshot(): void {
    this.before = new Map(executableConfigFiles(this.root).map((f) => [f, fileHash(f)]));
  }

  /** Record files changed since the snapshot; returns them. Call after each turn and on close. */
  record(): string[] {
    const changed: string[] = [];
    for (const f of new Set([...this.before.keys(), ...executableConfigFiles(this.root)])) {
      const now = fileHash(f);
      if (now !== undefined && now !== this.before.get(f)) changed.push(f);
    }
    if (changed.length > 0) {
      const marks = readMarks(this.file);
      for (const f of changed) marks[realish(f)] = fileHash(f)!;
      writeMarks(this.file, marks);
      this.snapshot();
    }
    return changed;
  }
}

/** True when a Fry session wrote this file as it now is, and `fry trust` has not been run since. */
export function changedBySession(configDir: string, file: string): boolean {
  const mark = readMarks(join(configDir, "config-changes.json"))[realish(file)];
  return mark !== undefined && mark === fileHash(file);
}

/** Forget the marks for files under a folder: `fry trust` accepts them as they are. */
export function acceptConfigChanges(configDir: string, under: string): number {
  const path = join(configDir, "config-changes.json");
  const marks = readMarks(path);
  const root = realish(resolve(under));
  const keep = Object.fromEntries(Object.entries(marks).filter(([f]) => !(f === root || f.startsWith(root + sep))));
  const removed = Object.keys(marks).length - Object.keys(keep).length;
  if (removed > 0) writeMarks(path, keep);
  return removed;
}

function readMarks(path: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeMarks(path: string, marks: Record<string, string>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(marks, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}
