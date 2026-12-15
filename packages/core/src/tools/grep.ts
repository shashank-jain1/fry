import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import { displayPath, resolvePath } from "./files.js";
import { type Tool, ToolError } from "./types.js";

interface Args {
  pattern: string;
  path?: string;
  glob?: string;
  mode?: "files" | "content" | "count";
  case_insensitive?: boolean;
  context?: number;
  limit?: number;
}

const DEFAULT_LIMIT = 200;
const OUTPUT_LIMIT = 30_000;

/**
 * Flags shared by grep and glob. Hidden files are searched but .git is not. `--no-require-git`
 * makes .gitignore count outside a git repository too, and `--no-config` ignores the user's
 * ripgrep config so results do not depend on the machine.
 */
export const RG_BASE = ["--hidden", "--glob", "!.git", "--no-require-git", "--no-config", "--color", "never"];

export const grepTool: Tool<Args> = {
  name: "grep",
  kind: "read",
  description:
    "Search file contents with ripgrep. Respects .gitignore. mode: files (default) lists matching files; content shows matching lines with line numbers; count gives matching lines per file.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression (Rust regex syntax)" },
      path: { type: "string", description: "File or folder to search; default the working directory" },
      glob: { type: "string", description: "Only files matching this glob, e.g. *.ts or src/**/*.py" },
      mode: { type: "string", enum: ["files", "content", "count"] },
      case_insensitive: { type: "boolean" },
      context: { type: "integer", description: "Lines of context around matches (content mode)" },
      limit: { type: "integer", description: "Maximum results; default 200" },
    },
    required: ["pattern"],
  },
  describe(args, state) {
    const path = resolvePath(state.root, args.path ?? ".");
    const shown = displayPath(state.root, path);
    const where = shown === "." ? "" : ` in ${shown}`;
    return { subject: shown, paths: [path], title: `Search "${args.pattern}"${where}` };
  },
  async execute(args, ctx) {
    const { state } = ctx;
    const target = resolvePath(state.root, args.path ?? ".");
    const shown = displayPath(state.root, target);
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new ToolError(`${shown} does not exist.`);
    // Run inside the folder so globs are relative to it, then report paths from the working directory.
    const dir = info.isDirectory() ? target : dirname(target);
    const only = info.isDirectory() ? [] : [basename(target)];
    const mode = args.mode ?? "files";
    const limit = Math.max(1, Math.floor(args.limit ?? DEFAULT_LIMIT));

    const flags = [...RG_BASE, "--sort", "path", "--null"];
    if (mode === "files") flags.push("--files-with-matches");
    else if (mode === "count") flags.push("--count", "--with-filename");
    else {
      flags.push("--line-number", "--with-filename", "--no-heading", "--max-columns", "300", "--max-columns-preview");
      if (args.context && args.context > 0) flags.push("--context", String(Math.floor(args.context)));
    }
    if (args.case_insensitive) flags.push("--ignore-case");
    if (args.glob) flags.push("--glob", args.glob);

    const [result, allowed] = await Promise.all([
      ripgrep([...flags, "--regexp", args.pattern, "--", ...only], dir, ctx.signal),
      // ripgrep lets a --glob match override .gitignore for files; keep only files it would list anyway.
      args.glob ? listFiles(dir, only, ctx.signal) : undefined,
    ]);
    const empty = { matches: 0, files: 0, mode, truncated: false };
    if (result.code === 2 && result.stdout === "") {
      return { content: result.stderr.trim().slice(0, 2000) || "ripgrep failed.", isError: true, details: empty };
    }

    const show = (raw: string) => displayPath(state.root, resolve(dir, raw));
    const keep = (raw: string) => !allowed || allowed.has(raw);
    let out: string[];
    let matches: number;
    let files: number;
    let shownCount: number;
    if (mode === "content") {
      ({ out, matches, files, shownCount } = formatContent(result.stdout, limit, show, keep));
    } else if (mode === "count") {
      const rows = result.stdout
        .split("\n")
        .map((row) => row.split("\0"))
        .filter((row): row is [string, string] => row.length === 2 && keep(row[0]!));
      matches = rows.reduce((sum, row) => sum + Number(row[1]), 0);
      files = rows.length;
      shownCount = Math.min(files, limit);
      out = rows.slice(0, limit).map(([raw, n]) => `${show(raw)}:${n}`);
    } else {
      const paths = result.stdout.split("\0").filter((raw) => raw !== "" && keep(raw));
      matches = files = paths.length;
      shownCount = Math.min(files, limit);
      out = paths.slice(0, limit).map(show);
    }
    if (files === 0) return { content: "No matches.", details: empty };

    // limit counts matching lines in content mode and files otherwise.
    const available = mode === "content" ? matches : files;
    let truncated = shownCount < available || result.overflow;
    let text = out.join("\n");
    if (mode === "count") text += `\n\n${matches} matching lines in ${files} files.`;
    if (shownCount < available) {
      const unit = mode === "content" ? "matching lines" : "files";
      text += `\n\n[Showing ${shownCount} of ${available} ${unit}. Narrow the search or raise limit.]`;
    }
    if (result.overflow) text += "\n\n[Search stopped early: too much output. Narrow the pattern or path.]";
    if (result.code === 2) text += `\n\n[Some files could not be searched: ${result.stderr.trim().split("\n")[0] ?? ""}]`;
    const fit = state.spill.fit(text, OUTPUT_LIMIT, `grep-${ctx.callId}`);
    truncated ||= fit.cut;
    return { content: fit.text, details: { matches, files, mode, truncated } };
  },
};

/** Regroup `path\0N:text` lines under one heading per file, like `rg --heading`, up to `limit` matches. */
function formatContent(
  stdout: string,
  limit: number,
  show: (raw: string) => string,
  keep: (raw: string) => boolean,
): { out: string[]; matches: number; files: number; shownCount: number } {
  const out: string[] = [];
  const files = new Set<string>();
  let matches = 0;
  let shownCount = 0;
  let current: string | undefined;
  let gap = false;
  let stopped = false;
  for (const line of stdout.split("\n")) {
    if (line === "--") {
      gap = true;
      continue;
    }
    const nul = line.indexOf("\0");
    if (nul === -1) continue;
    const raw = line.slice(0, nul);
    const rest = line.slice(nul + 1);
    const m = /^\d+([:-])/.exec(rest);
    if (!m || !keep(raw)) continue;
    const isMatch = m[1] === ":";
    if (isMatch) {
      matches++;
      files.add(raw);
    }
    if (stopped) continue;
    if (isMatch && shownCount >= limit) {
      stopped = true;
      continue;
    }
    if (isMatch) shownCount++;
    if (raw !== current) {
      if (out.length > 0) out.push("");
      out.push(show(raw));
      current = raw;
    } else if (gap) {
      out.push("--");
    }
    gap = false;
    out.push(rest);
  }
  return { out, matches, files: files.size, shownCount };
}

export interface RgResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Output passed the byte cap and ripgrep was stopped. */
  overflow: boolean;
}

let bundled: string | null | undefined;

/** The ripgrep that ships with Fry (@vscode/ripgrep), if its binary is present for this platform. */
function bundledRipgrep(): string | undefined {
  if (bundled === undefined) {
    try {
      const { rgPath } = createRequire(import.meta.url)("@vscode/ripgrep") as { rgPath: string };
      bundled = existsSync(rgPath) ? rgPath : null;
    } catch {
      bundled = null;
    }
  }
  return bundled ?? undefined;
}

/** The ripgrep binary: `FRY_RG` if set, else the bundled one, else `rg` on the PATH. */
export function rgCommand(): string {
  return process.env.FRY_RG || bundledRipgrep() || "rg";
}

/** Run ripgrep in `cwd`. Exit 1 means no matches; 2 means an error. */
export function ripgrep(args: string[], cwd: string, signal: AbortSignal, maxBytes = 16_000_000): Promise<RgResult> {
  return new Promise((done, fail) => {
    const child = spawn(rgCommand(), args, { cwd, signal, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let overflow = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (overflow) return;
      out.push(chunk);
      size += chunk.length;
      if (size > maxBytes) {
        overflow = true;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") fail(new ToolError("ripgrep (rg) is not installed, so grep and glob are unavailable. Use bash instead."));
      else fail(error);
    });
    child.on("close", (code) => {
      if (signal.aborted) return fail(signal.reason instanceof Error ? signal.reason : new Error("Interrupted."));
      let stdout = Buffer.concat(out).toString("utf8");
      // A cut-off last entry is dropped rather than shown half-written.
      if (overflow) stdout = stdout.slice(0, Math.max(0, stdout.lastIndexOf("\n"), stdout.lastIndexOf("\0")));
      done({ code, stdout, stderr: Buffer.concat(err).toString("utf8"), overflow });
    });
  });
}

/** The files ripgrep would search in `cwd`, as it prints them. */
export async function listFiles(cwd: string, only: string[], signal: AbortSignal): Promise<Set<string>> {
  const result = await ripgrep(["--files", ...RG_BASE, "--null", "--", ...only], cwd, signal);
  return new Set(result.stdout.split("\0").filter((p) => p !== ""));
}
