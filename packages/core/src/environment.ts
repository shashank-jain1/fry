import { existsSync, readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";

/** Find the git branch for a directory by reading .git/HEAD, without spawning git. */
export function gitBranch(cwd: string): string | undefined {
  let dir = cwd;
  for (;;) {
    const head = join(dir, ".git", "HEAD");
    if (existsSync(head)) {
      try {
        const ref = readFileSync(head, "utf8").trim();
        const match = /^ref: refs\/heads\/(.+)$/.exec(ref);
        return match ? match[1] : `detached at ${ref.slice(0, 8)}`;
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function localDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * The volatile facts the model should know. Kept coarse (the date, not the time) so the
 * snapshot changes rarely and a new one is only sent when something actually changed.
 */
export function environmentSnapshot(cwd: string, now: Date = new Date()): Record<string, string> {
  const branch = gitBranch(cwd);
  return {
    cwd,
    platform: `${platform()} ${arch()}`,
    date: localDate(now),
    git: branch ? `yes, branch ${branch}` : "not a git repository",
  };
}

export function snapshotsEqual(a: Record<string, string> | undefined, b: Record<string, string>): boolean {
  if (!a) return false;
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every((k) => a[k] === b[k]);
}
