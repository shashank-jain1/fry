import { execFile } from "node:child_process";
import { ToolError } from "./types.js";

/**
 * Text views of files the model cannot read as plain text: PDFs (through pdftotext) and
 * Jupyter notebooks. Both page with offset and limit, counted in pages or cells.
 */

const MAX_CHARS = 50_000;
const OUTPUT_CHARS = 2_000;

export interface FormatView {
  content: string;
  details: Record<string, unknown>;
}

/** Pages of a PDF as text. offset is the first page (from 1), limit the number of pages (default 20). */
export async function readPdf(path: string, shown: string, offset = 1, limit = 20, signal?: AbortSignal): Promise<FormatView> {
  const first = Math.max(1, offset);
  const last = first + Math.max(1, Math.min(limit, 100)) - 1;
  let text: string;
  try {
    text = await run("pdftotext", ["-layout", "-enc", "UTF-8", "-f", String(first), "-l", String(last), path, "-"], signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new ToolError(`${shown} is a PDF, and reading PDFs needs pdftotext (poppler-utils), which is not installed.`);
    const message = error instanceof Error ? error.message : String(error);
    if (/Wrong page range|first page/i.test(message)) throw new ToolError(`${shown} has fewer than ${first} pages.`);
    throw new ToolError(`Could not read ${shown}: ${message.split("\n")[0]}`);
  }
  const pages = text.split("\f");
  if (pages.at(-1)?.trim() === "") pages.pop();
  const total = await pageCount(path, signal);
  const parts: string[] = [];
  let used = 0;
  let shownLast = first - 1;
  for (const [i, page] of pages.entries()) {
    const body = page.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
    const block = `--- page ${first + i} ---\n${body || "(no text on this page; it may be a scanned image)"}`;
    if (used + block.length > MAX_CHARS && parts.length > 0) break;
    parts.push(block);
    used += block.length;
    shownLast = first + i;
  }
  let content = parts.join("\n\n");
  if (total !== undefined && shownLast < total) content += `\n\n[Pages ${first}–${shownLast} of ${total}. Use offset=${shownLast + 1} to read on.]`;
  return { content, details: { path: shown, format: "pdf", pages: shownLast - first + 1, total, offset: first } };
}

async function pageCount(path: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    const info = await run("pdfinfo", [path], signal);
    const match = /^Pages:\s+(\d+)/m.exec(info);
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

function run(cmd: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60_000, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      if (error) {
        // A non-zero exit has a numeric code; its stderr says more than "Command failed".
        if (typeof (error as { code?: unknown }).code === "number" && stderr.trim()) error.message = stderr.trim();
        reject(error);
      } else resolve(stdout);
    });
  });
}

interface NotebookCell {
  cell_type?: string;
  source?: string | string[];
  outputs?: NotebookOutput[];
  execution_count?: number | null;
}

interface NotebookOutput {
  output_type?: string;
  text?: string | string[];
  data?: Record<string, unknown>;
  ename?: string;
  evalue?: string;
}

/** Cells of a Jupyter notebook with their outputs. offset is the first cell (from 1), limit the count. */
export function readNotebook(raw: string, shown: string, offset = 1, limit = 200): FormatView {
  let nb: { cells?: NotebookCell[]; metadata?: { language_info?: { name?: string }; kernelspec?: { language?: string } } };
  try {
    nb = JSON.parse(raw);
  } catch {
    throw new ToolError(`${shown} is not a valid notebook (the JSON does not parse).`);
  }
  const cells = Array.isArray(nb.cells) ? nb.cells : [];
  const language = nb.metadata?.language_info?.name ?? nb.metadata?.kernelspec?.language ?? "python";
  if (cells.length === 0) return { content: `${shown} has no cells.`, details: { path: shown, format: "notebook", cells: 0, total: 0 } };
  const first = Math.max(1, offset);
  if (first > cells.length) throw new ToolError(`${shown} has ${cells.length} cells; offset ${first} is past the end.`);
  const parts: string[] = [];
  let used = 0;
  let last = first - 1;
  for (let i = first; i <= Math.min(cells.length, first + Math.max(1, limit) - 1); i++) {
    const block = renderCell(cells[i - 1]!, i, language);
    if (used + block.length > MAX_CHARS && parts.length > 0) break;
    parts.push(block);
    used += block.length;
    last = i;
  }
  let content = `Notebook (${language}), ${cells.length} cells. To change it, edit the .ipynb JSON.\n\n${parts.join("\n\n")}`;
  if (last < cells.length) content += `\n\n[Cells ${first}–${last} of ${cells.length}. Use offset=${last + 1} to read on.]`;
  return { content, details: { path: shown, format: "notebook", cells: last - first + 1, total: cells.length, offset: first } };
}

function renderCell(cell: NotebookCell, index: number, language: string): string {
  const source = joinText(cell.source);
  const kind = cell.cell_type ?? "code";
  if (kind !== "code") return `[cell ${index}] ${kind}\n${source}`;
  const count = typeof cell.execution_count === "number" ? ` (run ${cell.execution_count})` : "";
  const lines = [`[cell ${index}] code${count}`, `\`\`\`${language}`, source, "```"];
  const outputs = (cell.outputs ?? []).map(renderOutput).filter(Boolean);
  if (outputs.length > 0) lines.push("Output:", ...outputs);
  return lines.join("\n");
}

function renderOutput(out: NotebookOutput): string {
  if (out.output_type === "error") return `${out.ename ?? "Error"}: ${out.evalue ?? ""}`;
  if (out.output_type === "stream") return clip(joinText(out.text));
  const data = out.data ?? {};
  const notes: string[] = [];
  for (const mime of Object.keys(data)) {
    if (mime.startsWith("image/")) notes.push(`[image: ${mime}]`);
  }
  const text = data["text/plain"];
  if (text !== undefined) notes.unshift(clip(joinText(text as string | string[])));
  else if (data["text/html"] !== undefined) notes.unshift("[html output]");
  return notes.join("\n");
}

function joinText(value: string | string[] | undefined): string {
  if (value === undefined) return "";
  return (Array.isArray(value) ? value.join("") : value).replace(/\n$/, "");
}

function clip(text: string): string {
  return text.length > OUTPUT_CHARS ? `${text.slice(0, OUTPUT_CHARS)}… [output cut]` : text;
}
