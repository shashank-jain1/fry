import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { displayPath, resolvePath } from "./files.js";
import { listFiles, RG_BASE, ripgrep } from "./grep.js";
import { type Tool, ToolError } from "./types.js";

interface Args {
  pattern: string;
  path?: string;
}

const MAX_PATHS = 500;

export const globTool: Tool<Args> = {
  name: "glob",
  kind: "read",
  description:
    "Find files by glob pattern, e.g. **/*.ts or src/**/test_*.py. A pattern without / matches file names at any depth. Respects .gitignore. Newest first, up to 500 paths.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern, relative to path" },
      path: { type: "string", description: "Folder to search; default the working directory" },
    },
    required: ["pattern"],
  },
  describe(args, state) {
    const path = resolvePath(state.root, args.path ?? ".");
    const shown = displayPath(state.root, path);
    const where = shown === "." ? "" : ` in ${shown}`;
    return { subject: shown, paths: [path], title: `Find ${args.pattern}${where}` };
  },
  async execute(args, ctx) {
    const { state } = ctx;
    const dir = resolvePath(state.root, args.path ?? ".");
    const shown = displayPath(state.root, dir);
    const info = await stat(dir).catch(() => undefined);
    if (!info) throw new ToolError(`${shown} does not exist.`);
    if (!info.isDirectory()) throw new ToolError(`${shown} is a file, not a folder.`);
    const pattern = args.pattern.trim().replace(/^\.\//, "");

    const [matched, visible] = await Promise.all([
      ripgrep(["--files", ...RG_BASE, "--null", "--glob", pattern], dir, ctx.signal),
      // A --glob match overrides .gitignore in ripgrep; keep only files it lists without one.
      listFiles(dir, [], ctx.signal),
    ]);
    if (matched.code === 2 && matched.stdout === "") {
      return { content: matched.stderr.trim().slice(0, 2000) || "ripgrep failed.", isError: true, details: { count: 0, truncated: false } };
    }
    const found = matched.stdout.split("\0").filter((p) => p !== "" && visible.has(p));
    if (found.length === 0) return { content: "No files match.", details: { count: 0, truncated: false } };

    const dated = await Promise.all(
      found.map(async (p) => {
        const abs = resolve(dir, p);
        const mtime = await stat(abs).then((s) => s.mtimeMs, () => 0);
        return { shown: displayPath(state.root, abs), mtime };
      }),
    );
    dated.sort((a, b) => b.mtime - a.mtime || (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0));
    const truncated = dated.length > MAX_PATHS;
    let content = dated
      .slice(0, MAX_PATHS)
      .map((f) => f.shown)
      .join("\n");
    if (truncated) content += `\n\n[${dated.length - MAX_PATHS} more not shown. Narrow the pattern or path.]`;
    return { content, details: { count: dated.length, truncated } };
  },
};
