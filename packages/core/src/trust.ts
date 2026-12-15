import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
      return paths.filter((p): p is string => typeof p === "string" && p.startsWith("/"));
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
