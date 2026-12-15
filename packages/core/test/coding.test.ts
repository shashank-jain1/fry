import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog } from "../src/log.js";
import { exportJsonl, exportMarkdown } from "../src/export.js";
import { createToolState } from "../src/tools/registry.js";
import { readTool } from "../src/tools/read.js";
import { buildRepoMap, extractSymbols, renderMap, repoMapTool } from "../src/tools/repo-map.js";
import type { ToolContext } from "../src/tools/types.js";

function ctxFor(root: string): ToolContext {
  return { state: createToolState(root, join(root, ".spill")), callId: "c1", signal: new AbortController().signal, progress: () => {} };
}

/** A minimal valid PDF with one line of text per page, offsets computed so pdftotext accepts it. */
function makePdf(pages: string[]): Buffer {
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  pages.forEach((text, i) => {
    const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
    objects[pageIds[i]!] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i]! + 1} 0 R >>`;
    objects[pageIds[i]! + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = body.length;
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

const hasPdftotext = (() => {
  try {
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("read: other formats", () => {
  it.skipIf(!hasPdftotext)("reads a PDF by page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-pdf-"));
    writeFileSync(join(dir, "doc.pdf"), makePdf(["First page text", "Second page text", "Third page text"]));
    const all = await readTool.execute({ path: "doc.pdf" }, ctxFor(dir));
    expect(all.content).toContain("--- page 1 ---\nFirst page text");
    expect(all.content).toContain("--- page 3 ---\nThird page text");
    expect(all.details).toMatchObject({ format: "pdf", pages: 3, total: 3 });

    const one = await readTool.execute({ path: "doc.pdf", offset: 2, limit: 1 }, ctxFor(dir));
    expect(one.content).toContain("Second page text");
    expect(one.content).not.toContain("First page");
    expect(one.content).toContain("[Pages 2–2 of 3. Use offset=3 to read on.]");
    await expect(readTool.execute({ path: "doc.pdf", offset: 9 }, ctxFor(dir))).rejects.toThrow(/fewer than 9 pages/);
  });

  it("reads a notebook as cells with outputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-nb-"));
    const nb = {
      metadata: { language_info: { name: "python" } },
      cells: [
        { cell_type: "markdown", source: ["# Analysis\n", "Load the data."] },
        { cell_type: "code", execution_count: 1, source: "import pandas as pd\ndf = pd.read_csv('x.csv')", outputs: [] },
        { cell_type: "code", execution_count: 2, source: ["df.head()"], outputs: [{ output_type: "execute_result", data: { "text/plain": ["   a  b\n", "0  1  2"], "image/png": "iVBOR" } }] },
        { cell_type: "code", execution_count: 3, source: "1/0", outputs: [{ output_type: "error", ename: "ZeroDivisionError", evalue: "division by zero" }] },
      ],
    };
    writeFileSync(join(dir, "a.ipynb"), JSON.stringify(nb));
    const out = await readTool.execute({ path: "a.ipynb" }, ctxFor(dir));
    expect(out.content).toContain("Notebook (python), 4 cells.");
    expect(out.content).toContain("[cell 1] markdown\n# Analysis\nLoad the data.");
    expect(out.content).toContain("[cell 2] code (run 1)\n```python\nimport pandas as pd");
    expect(out.content).toContain("Output:\n   a  b\n0  1  2\n[image: image/png]");
    expect(out.content).toContain("ZeroDivisionError: division by zero");
    const part = await readTool.execute({ path: "a.ipynb", offset: 2, limit: 1 }, ctxFor(dir));
    expect(part.content).toContain("[Cells 2–2 of 4. Use offset=3 to read on.]");
    writeFileSync(join(dir, "bad.ipynb"), "{not json");
    await expect(readTool.execute({ path: "bad.ipynb" }, ctxFor(dir))).rejects.toThrow(/not a valid notebook/);
  });
});

describe("repo map", () => {
  it("extracts top-level symbols per language", () => {
    const ts = extractSymbols(
      "export class Session {}\nexport async function run() {}\ninterface Hidden {}\n  function nested() {}\nexport const LIMIT = 3;\nexport default function main() {}",
      { exts: [".ts"], patterns: [/^export\s+(?:default\s+)?(?:async\s+)?(?:class|function|interface|const)\s+(\w+)/, /^(?:class|function|interface)\s+(\w+)/] },
    );
    expect(ts).toEqual(["Session", "run", "Hidden", "LIMIT", "main"]);
  });

  it("maps a repository with the most used files first and fits the budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-map-"));
    mkdirSync(join(dir, "src", "util"), { recursive: true });
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "src", "core.ts"), "export class Engine {}\nexport function startEngine() {}\n");
    writeFileSync(join(dir, "src", "util", "strings.ts"), "export function padLeft() {}\n");
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, "app", `page${i}.ts`), `import { Engine } from "../src/core.js";\nexport function render${i}() { return new Engine(); }\n`);
    writeFileSync(join(dir, "tool.py"), "class Runner:\n    def go(self):\n        pass\n\ndef helper():\n    pass\n");
    writeFileSync(join(dir, "README.md"), "# not code\n");

    const full = await buildRepoMap(dir, new AbortController().signal);
    expect(full.files).toBe(9);
    expect(full.text).toContain("src/\n  core.ts: Engine, startEngine");
    expect(full.text).toContain("tool.py: Runner, helper");
    expect(full.text).not.toContain("README");

    // With room for only a couple of files, the one everything imports wins.
    const tight = await buildRepoMap(dir, new AbortController().signal, 60);
    expect(tight.text).toContain("core.ts: Engine");
    expect(tight.shown).toBeLessThan(9);
    expect(tight.text).toMatch(/app\/ \(6 files not shown\)|… \d+ more/);

    const tool = await repoMapTool.execute({ path: "src" }, ctxFor(dir));
    expect(tool.content).toMatch(/^Repository map of src: 2 source files, 2 shown\./);
  });

  it("renders folders in path order with counts of what was left out", () => {
    const { text, shown } = renderMap(
      [
        { path: "b/x.ts", symbols: ["X"], score: 1 },
        { path: "a/y.ts", symbols: ["Y"], score: 5 },
        { path: "a/z.ts", symbols: [], score: 0 },
      ],
      12,
    );
    expect(shown).toBe(1);
    expect(text).toBe("a/\n  y.ts: Y\n  … 1 more\nb/ (1 files not shown)");
  });
});

describe("export", () => {
  it("writes a Markdown transcript and JSON lines from the log", () => {
    const log = new EventLog(":memory:");
    const id = log.createSession({ cwd: "/w", model: "test/m", now: 0 });
    log.setTitle(id, "Fix the bug");
    log.append(id, { type: "user.message", text: 'fix it @a.ts\n\n<file path="a.ts">\nconst x = 1;\n</file>' });
    log.append(id, {
      type: "assistant.message",
      model: "test/m",
      parts: [
        { type: "thinking", text: "hmm" },
        { type: "text", text: "Reading." },
        { type: "toolCall", id: "c1", name: "read", args: { path: "a.ts" } },
      ],
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.0123 },
      stopReason: "toolUse",
      durationMs: 5,
    });
    log.append(id, { type: "tool.result", callId: "c1", name: "read", content: "1\tconst x = ```1```;", isError: false, durationMs: 1 });
    log.append(id, { type: "notice", level: "warning", text: "careful" });
    const row = log.findSession(id)!;
    const md = exportMarkdown(row, log.events(id));
    expect(md).toContain("# Fix the bug");
    expect(md).toContain("## User\n\nfix it @a.ts\n\n*Attached: a.ts*");
    expect(md).not.toContain("const x = 1;");
    expect(md).not.toContain("hmm");
    expect(md).toContain('**Tool call** `read`\n\n```json\n{\n  "path": "a.ts"\n}\n```');
    expect(md).toContain("````\n1\tconst x = ```1```;\n````");
    expect(md).toContain("> **warning:** careful");
    expect(md).toContain("Total cost: $0.0123");
    expect(exportMarkdown(row, log.events(id), { thinking: true })).toContain("> Thinking: hmm");

    const lines = exportJsonl(log.events(id)).trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: "user.message" });
  });
});
