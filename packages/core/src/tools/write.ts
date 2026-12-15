import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { compactDiff, diffLines } from "./diff.js";
import { displayPath, resolvePath } from "./files.js";
import type { Tool } from "./types.js";

interface Args {
  path: string;
  content: string;
}

export const writeTool: Tool<Args> = {
  name: "write",
  kind: "write",
  description:
    "Create a file, or replace a whole file you have already read. Creates missing folders. Prefer edit for changes to existing files.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path" },
      content: { type: "string", description: "The complete file content" },
    },
    required: ["path", "content"],
  },
  describe(args, state) {
    const path = resolvePath(state.root, args.path);
    const shown = displayPath(state.root, path);
    return { subject: shown, paths: [path], title: `Write ${shown}` };
  },
  async preview(args, state) {
    const path = resolvePath(state.root, args.path);
    const old = await readFile(path, "utf8").catch(() => "");
    return renderPreview(diffLines(old, args.content));
  },
  async execute(args, ctx) {
    const { state } = ctx;
    const path = resolvePath(state.root, args.path);
    const shown = displayPath(state.root, path);
    state.files.assertFresh(path, shown);
    const old = await readFile(path, "utf8").catch(() => undefined);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, args.content);
    state.files.mark(path);
    const lines = args.content === "" ? 0 : args.content.split("\n").length - (args.content.endsWith("\n") ? 1 : 0);
    const diff = diffLines(old ?? "", args.content);
    return {
      content: `${old === undefined ? "Created" : "Replaced"} ${shown} (${lines} lines).`,
      details: { path: shown, created: old === undefined, lines, diff: compactDiff(diff) },
    };
  },
};

/** Plain-text diff for the approval prompt. */
export function renderPreview(diff: ReturnType<typeof diffLines>, max = 40): string {
  const out: string[] = [];
  for (const hunk of diff.hunks) {
    if (out.length > 0) out.push("…");
    for (const line of hunk) {
      const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
      out.push(`${sign} ${line.text}`);
    }
  }
  if (out.length > max) return [...out.slice(0, max), `… ${out.length - max} more lines`].join("\n");
  return out.join("\n");
}
