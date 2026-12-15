import { existsSync, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseFrontmatter } from "./frontmatter.js";

/** Where to look for extension folders. */
export interface DiscoverOptions {
  /** The working directory; project folders are searched from here up to the repository root. */
  cwd: string;
  /** The user's home directory. */
  home: string;
  /** Fry's user configuration folder, normally ~/.config/fry. */
  configDir: string;
}

/** One folder that may hold `skills`, `commands` or `agents`. */
export interface ExtensionRoot {
  scope: "project" | "user";
  origin: "fry" | "claude" | "agents";
  dir: string;
}

const PROJECT_FOLDERS = [
  { origin: "fry", name: ".fry" },
  { origin: "claude", name: ".claude" },
  { origin: "agents", name: ".agents" },
] as const;

/**
 * Every extension root in priority order, highest first (phase 3 spec, section 2):
 * for each project folder from `cwd` upward, its `.fry`, `.claude` and `.agents`; then the
 * user folders `configDir`, `~/.claude` and `~/.agents`. The upward walk stops after the
 * first folder containing `.git`, or, outside a repository, before the home directory
 * (whose folders are user folders) or at the filesystem root. The caller appends
 * "skills", "commands" or "agents"; nothing else under `~/.claude` is ever read.
 */
export function extensionRoots(opts: DiscoverOptions): ExtensionRoot[] {
  const home = resolve(opts.home);
  const roots: ExtensionRoot[] = [];
  for (const dir of projectDirs(resolve(opts.cwd), home)) {
    for (const folder of PROJECT_FOLDERS) roots.push({ scope: "project", origin: folder.origin, dir: join(dir, folder.name) });
  }
  roots.push(
    { scope: "user", origin: "fry", dir: resolve(opts.configDir) },
    { scope: "user", origin: "claude", dir: join(home, ".claude") },
    { scope: "user", origin: "agents", dir: join(home, ".agents") },
  );
  return dedupe(roots);
}

/** Folders from `cwd` up to the repository root (or to just below home, or to `/`). */
function projectDirs(cwd: string, home: string): string[] {
  const dirs: string[] = [];
  let dir = cwd;
  for (;;) {
    if (dir === home) break;
    dirs.push(dir);
    if (existsSync(join(dir, ".git"))) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs;
}

/** Skill and agent names: lower-case letters, digits and hyphens, at most 64 characters. */
export const EXTENSION_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A folder entry, with symbolic links already followed. */
export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  isFile: boolean;
}

/**
 * The entries of a folder, sorted by name. A missing folder has no entries; any other
 * failure is added to `warnings`. Hidden entries (starting with ".") are skipped.
 */
export function listDir(dir: string, warnings: string[]): DirEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") warnings.push(`${dir}: cannot list folder: ${errorMessage(error)}`);
    return [];
  }
  const entries: DirEntry[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    const path = join(dir, name);
    const info = statSafe(path);
    if (info) entries.push({ name, path, isDir: info.isDirectory(), isFile: info.isFile() });
  }
  return entries;
}

function statSafe(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

/** Read and split a definition file; failures become a warning and undefined. */
export function readDefinition(file: string, warnings: string[]): { data: Record<string, unknown>; body: string } | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    warnings.push(`${file}: cannot read: ${errorMessage(error)}`);
    return undefined;
  }
  try {
    return parseFrontmatter(text);
  } catch (error) {
    warnings.push(`${file}: ${errorMessage(error)}`);
    return undefined;
  }
}

/** A frontmatter field as a trimmed string; undefined when absent, empty or not a string. */
export function stringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keep the first of any repeated folder, e.g. when configDir sits inside the project. */
function dedupe(roots: ExtensionRoot[]): ExtensionRoot[] {
  const seen = new Set<string>();
  return roots.filter((root) => {
    if (seen.has(root.dir)) return false;
    seen.add(root.dir);
    return true;
  });
}
