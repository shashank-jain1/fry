import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { nativePath, onWindows } from "../windows.js";
import { ToolError } from "./types.js";

/**
 * Resolve a path the model gave against the working directory. `~` means the home folder.
 * Symbolic links are followed, dangling ones included, so the result is where a read or write
 * really lands: a link inside the workspace that points outside it gives an outside path.
 */
export function resolvePath(root: string, input: string): string {
  // On Windows a path may come from bash, which writes C:\Users as /c/Users.
  const trimmed = onWindows ? nativePath(input.trim()) : input.trim();
  if (trimmed === "~") return realPath(homedir());
  if (trimmed.startsWith("~/")) return realPath(resolve(homedir(), trimmed.slice(2)));
  return realPath(isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed));
}

/** The path with every symbolic link resolved; for a path that does not exist yet, its nearest existing parent's. */
export function realPath(path: string, depth = 0): string {
  try {
    return realpathSync(path);
  } catch {
    if (depth > 40) return path;
    try {
      // A dangling link: a write would create its target, so the target is the real path.
      if (lstatSync(path).isSymbolicLink()) return realPath(resolve(dirname(path), readlinkSync(path)), depth + 1);
    } catch {
      // does not exist
    }
    const parent = dirname(path);
    if (parent === path) return path;
    return join(realPath(parent, depth + 1), basename(path));
  }
}

const realRoots = new Map<string, string>();
function realRoot(root: string): string {
  let real = realRoots.get(root);
  if (real === undefined) {
    real = realPath(root);
    if (realRoots.size > 100) realRoots.clear();
    realRoots.set(root, real);
  }
  return real;
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** True when `path` is the root or inside it, as given or once the root's own links are resolved. */
export function isInside(root: string, path: string): boolean {
  return within(root, path) || within(realRoot(root), path);
}

/** A path as the user would like to read it: relative inside the workspace, absolute outside. */
export function displayPath(root: string, path: string): string {
  // With forward slashes on Windows too: bash and the search tools take those, and eat the others.
  if (within(root, path)) return relative(root, path).split(sep).join("/") || ".";
  const real = realRoot(root);
  if (within(real, path)) return relative(real, path).split(sep).join("/") || ".";
  return path;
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
    if (seen === undefined) throw new ToolError(`Read ${shown} before changing it.`, undefined, "changed");
    if (seen !== mtime) throw new ToolError(`${shown} has changed since you read it. Read it again before changing it.`, undefined, "changed");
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
