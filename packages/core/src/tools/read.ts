import { readFile, stat } from "node:fs/promises";
import { displayPath, looksBinary, resolvePath } from "./files.js";
import { readNotebook, readPdf } from "./formats.js";
import { type Tool, ToolError } from "./types.js";

const MAX_LINES = 2000;
const MAX_BYTES = 50_000;
const MAX_LINE_CHARS = 2000;

interface Args {
  path: string;
  offset?: number;
  limit?: number;
}

export const readTool: Tool<Args> = {
  name: "read",
  kind: "read",
  description:
    "Read a text file. Returns numbered lines (number, tab, text). Reads up to 2000 lines; use offset (1-based line) and limit for more. Read a file before editing it. PDFs come back as text by page and notebooks (.ipynb) as cells with outputs; for those, offset and limit count pages or cells.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory or absolute" },
      offset: { type: "integer", description: "First line to read, from 1" },
      limit: { type: "integer", description: "Number of lines to read" },
    },
    required: ["path"],
  },
  describe(args, state) {
    const path = resolvePath(state.root, args.path);
    const shown = displayPath(state.root, path);
    return { subject: shown, paths: [path], title: `Read ${shown}` };
  },
  async execute(args, ctx) {
    const { state } = ctx;
    const path = resolvePath(state.root, args.path);
    const shown = displayPath(state.root, path);
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new ToolError(`${shown} does not exist.`);
    if (info.isDirectory()) throw new ToolError(`${shown} is a folder. Use glob or bash (ls) to list it.`);
    const lower = path.toLowerCase();
    if (lower.endsWith(".pdf")) return readPdf(path, shown, args.offset, args.limit, ctx.signal);
    if (lower.endsWith(".ipynb")) return readNotebook(await readFile(path, "utf8"), shown, args.offset, args.limit);
    const buffer = await readFile(path);
    if (looksBinary(buffer)) throw new ToolError(`${shown} is a binary file (${info.size} bytes) and cannot be shown as text.`);

    const all = buffer.toString("utf8").split("\n");
    if (all.at(-1) === "") all.pop();
    const total = all.length;
    state.files.mark(path);
    if (total === 0) return { content: `${shown} is empty.`, details: { path: shown, lines: 0, total: 0 } };

    const start = Math.max(1, args.offset ?? 1);
    if (start > total) throw new ToolError(`${shown} has ${total} lines; offset ${start} is past the end.`);
    const limit = Math.max(1, Math.min(args.limit ?? MAX_LINES, MAX_LINES));
    const out: string[] = [];
    let bytes = 0;
    let last = start - 1;
    for (let n = start; n <= Math.min(total, start + limit - 1); n++) {
      let line = all[n - 1]!;
      if (line.length > MAX_LINE_CHARS) line = `${line.slice(0, MAX_LINE_CHARS)}… [line cut at ${MAX_LINE_CHARS} characters]`;
      const row = `${n}\t${line}`;
      if (bytes + row.length > MAX_BYTES && out.length > 0) break;
      out.push(row);
      bytes += row.length + 1;
      last = n;
    }
    let content = out.join("\n");
    if (last < total) content += `\n\n[Lines ${start}–${last} of ${total}. Use offset=${last + 1} to read on.]`;
    return { content, details: { path: shown, lines: last - start + 1, total, offset: start } };
  },
};
