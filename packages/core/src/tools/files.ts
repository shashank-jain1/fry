import { statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { ToolError } from "./types.js";

/** Resolve a path the model gave against the working directory. `~` means the home folder. */
export function resolvePath(root: string, input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** A path as the user would like to read it: relative inside the workspace, absolute outside. */
export function displayPath(root: string, path: string): string {
  if (!isInside(root, path)) return path;
  return relative(root, path) || ".";
}

/**
 * Remembers which files this session has read or written, and when they last changed.
 * An edit is only allowed to a file the model has seen in its current state.
 */
export class FileTracker {
  private seen = new Map<string, number>();

  /** Record that the model has seen the file as it is now. */
  mark(path: string): void {
    const mtime = mtimeOf(path);
    if (mtime !== undefined) this.seen.set(path, mtime);
  }

  has(path: string): boolean {
    return this.seen.has(path);
  }

  /** Throw a model-readable error unless the file is unseen-and-new, or seen and unchanged. */
  assertFresh(path: string, shown: string): void {
    const mtime = mtimeOf(path);
    if (mtime === undefined) return; // a new file needs no prior read
    const seen = this.seen.get(path);
    if (seen === undefined) throw new ToolError(`Read ${shown} before changing it.`);
    if (seen !== mtime) throw new ToolError(`${shown} has changed since you read it. Read it again before changing it.`);
  }
}

function mtimeOf(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** True when the bytes look like a binary file (a NUL byte in the first 8 KB). */
export function looksBinary(buffer: Buffer): boolean {
  const n = Math.min(buffer.length, 8192);
  for (let i = 0; i < n; i++) if (buffer[i] === 0) return true;
  return false;
}
