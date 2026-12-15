import { isInside } from "./files.js";
import type { ToolKind } from "./types.js";

interface Entry {
  kind: ToolKind;
  paths: string[];
  done: Promise<unknown>;
}

const READ_POOL = 8;

/**
 * Orders tool runs within one step:
 * - reads run in parallel (up to 8 at once), after any earlier write to an overlapping path
 * - writes wait for earlier calls touching an overlapping path; writes to different files run together
 * - exec is a barrier: it waits for everything before it, and everything after waits for it
 * - meta runs at once
 * Callers still commit results in the order the model made the calls.
 */
export class Scheduler {
  private entries: Entry[] = [];
  private active = 0;
  private waiting: (() => void)[] = [];

  /** Queue `run` behind the calls it must follow. Call in the order the model made the calls. */
  schedule<T>(kind: ToolKind, paths: string[], run: () => Promise<T>): Promise<T> {
    const deps = this.dependencies(kind, paths);
    const task = (async () => {
      await Promise.allSettled(deps);
      if (kind !== "read") return run();
      await this.acquire();
      try {
        return await run();
      } finally {
        this.release();
      }
    })();
    this.entries.push({ kind, paths, done: task });
    return task;
  }

  /** Wait for everything scheduled so far. */
  async idle(): Promise<void> {
    await Promise.allSettled(this.entries.map((e) => e.done));
  }

  private dependencies(kind: ToolKind, paths: string[]): Promise<unknown>[] {
    if (kind === "meta") return [];
    if (kind === "exec") return this.entries.map((e) => e.done);
    const deps: Promise<unknown>[] = [];
    for (const e of this.entries) {
      if (e.kind === "exec") deps.push(e.done);
      else if (e.kind === "write" && overlaps(e.paths, paths)) deps.push(e.done);
      else if (kind === "write" && e.kind === "read" && overlaps(e.paths, paths)) deps.push(e.done);
    }
    return deps;
  }

  private acquire(): Promise<void> {
    if (this.active < READ_POOL) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(() => {
      this.active++;
      resolve();
    }));
  }

  private release(): void {
    this.active--;
    this.waiting.shift()?.();
  }
}

/** Paths overlap when one equals or contains the other. A call with no paths overlaps nothing. */
function overlaps(a: string[], b: string[]): boolean {
  return a.some((x) => b.some((y) => isInside(x, y) || isInside(y, x)));
}
