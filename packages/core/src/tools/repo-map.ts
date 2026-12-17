import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { displayPath, resolvePath } from "./files.js";
import { listFiles } from "./grep.js";
import { type Tool, ToolError } from "./types.js";

/**
 * A compact map of a repository: its source files with their top-level symbols, the most
 * important files first. Importance is how many other files use a file's symbols or import
 * it, plus how often git saw it change recently. Symbols come from per-language patterns: good enough
 * to orient, with no native parser to install.
 */

interface Args {
  path?: string;
}

const MAX_FILES = 5_000;
const MAX_FILE_BYTES = 256_000;
const DEFAULT_BUDGET_CHARS = 16_000; // about 4,000 tokens
const MAX_SYMBOLS_PER_FILE = 12;

interface Lang {
  exts: string[];
  patterns: RegExp[];
  imports?: RegExp;
}

const TS_JS: Lang = {
  exts: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
  patterns: [
    /^export\s+(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|function\*?|interface|type|enum|const|let|var|namespace)\s+([A-Za-z_$][\w$]*)/,
    /^(?:abstract\s+)?(?:async\s+)?(?:class|function\*?|interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  ],
  imports: /(?:from\s+|require\(\s*|import\(\s*|^import\s+)["']([^"']+)["']/gm,
};

const LANGS: Lang[] = [
  TS_JS,
  { exts: [".py"], patterns: [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/, /^class\s+([A-Za-z_]\w*)/], imports: /^\s*(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/gm },
  { exts: [".go"], patterns: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, /^type\s+([A-Za-z_]\w*)/] },
  {
    exts: [".rs"],
    patterns: [/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|mod|const|static)\s+([A-Za-z_]\w*)/, /^impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([A-Za-z_][\w:]*)/],
    imports: /^\s*(?:use|mod)\s+([\w:]+)/gm,
  },
  { exts: [".java", ".kt", ".scala", ".cs"], patterns: [/^\s{0,4}(?:public\s+|private\s+|protected\s+|internal\s+)?(?:abstract\s+|final\s+|sealed\s+|static\s+|data\s+|open\s+)*(?:class|interface|enum|record|object|struct)\s+([A-Za-z_]\w*)/] },
  { exts: [".rb"], patterns: [/^\s{0,2}(?:class|module)\s+([A-Z]\w*(?:::\w+)*)/, /^\s{0,2}def\s+(?:self\.)?([a-z_]\w*[?!]?)/] },
  { exts: [".php"], patterns: [/^(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/, /^function\s+([A-Za-z_]\w*)/] },
  { exts: [".swift"], patterns: [/^(?:public\s+|open\s+|internal\s+)?(?:final\s+)?(?:class|struct|enum|protocol|extension|func)\s+([A-Za-z_]\w*)/] },
  {
    exts: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"],
    patterns: [/^(?:class|struct|enum|union|namespace)\s+([A-Za-z_]\w*)\s*[:{]?/, /^(?:[A-Za-z_][\w:<>*&\s]*?\s+\**)([A-Za-z_][\w:]*)\s*\([^;]*$/],
    imports: /^\s*#include\s+"([^"]+)"/gm,
  },
];

const BY_EXT = new Map<string, Lang>(LANGS.flatMap((l) => l.exts.map((e) => [e, l] as const)));
const NOT_SYMBOLS = new Set(["if", "for", "while", "switch", "return", "else", "main_", "sizeof"]);

export interface MapFile {
  path: string;
  symbols: string[];
  score: number;
}

/** Build the map of `dir`, fitted to about `budgetChars` characters. */
export async function buildRepoMap(dir: string, signal: AbortSignal, budgetChars = DEFAULT_BUDGET_CHARS): Promise<{ text: string; files: number; shown: number }> {
  const all = [...(await listFiles(dir, [], signal))].filter((p) => BY_EXT.has(extname(p).toLowerCase())).sort();
  const listed = all.slice(0, MAX_FILES);
  const imported = new Map<string, number>();
  const symbols = new Map<string, string[]>();
  const texts = new Map<string, string>();

  await Promise.all(
    listed.map(async (rel) => {
      const abs = join(dir, rel);
      const size = await stat(abs).then((s) => s.size, () => 0);
      if (size === 0 || size > MAX_FILE_BYTES) {
        symbols.set(rel, []);
        return;
      }
      const text = await readFile(abs, "utf8").catch(() => "");
      const lang = BY_EXT.get(extname(rel).toLowerCase())!;
      symbols.set(rel, extractSymbols(text, lang));
      texts.set(rel, text);
      for (const target of importTargets(text, lang)) imported.set(target, (imported.get(target) ?? 0) + 1);
    }),
  );

  const used = symbolUse(symbols, texts);
  const churn = await gitChurn(dir, signal);
  const files: MapFile[] = listed.map((path) => {
    const stem = basename(path, extname(path));
    const keyed = stem === "index" || stem === "__init__" || stem === "mod" ? basename(dirname(path)) : stem;
    const refs = Math.max(imported.get(keyed) ?? 0, used.get(path) ?? 0);
    const changes = churn.get(path) ?? 0;
    const syms = symbols.get(path) ?? [];
    const testy = /(^|[/._-])(tests?|spec|__tests__|fixtures?)([/._-]|$)/i.test(path) ? 0.5 : 1;
    return { path, symbols: syms, score: (refs * 3 + Math.log2(1 + changes) * 2 + Math.min(syms.length, 6) * 0.3 + 0.1) * testy };
  });
  return { ...renderMap(files, budgetChars), files: files.length };
}

/** Top-level symbols of one file, in order, without duplicates. */
export function extractSymbols(text: string, lang: Lang): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (line.length > 400) continue;
    for (const pattern of lang.patterns) {
      const match = pattern.exec(line);
      const name = match?.[1];
      if (!name || NOT_SYMBOLS.has(name) || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
      break;
    }
    if (out.length >= MAX_SYMBOLS_PER_FILE * 2) break;
  }
  return out;
}

/**
 * For each file, how many other files mention one of its symbols. Names defined in more than
 * three files (run, Args, init) say nothing about who uses whom and are ignored.
 */
function symbolUse(symbols: ReadonlyMap<string, string[]>, texts: ReadonlyMap<string, string>): Map<string, number> {
  const owners = new Map<string, string[]>();
  for (const [file, names] of symbols) {
    for (const name of names) {
      if (name.length < 4) continue;
      const list = owners.get(name) ?? [];
      list.push(file);
      owners.set(name, list);
    }
  }
  const users = new Map<string, Set<string>>();
  for (const [file, text] of texts) {
    const seen = new Set<string>();
    for (const match of text.matchAll(/[A-Za-z_$][\w$]{3,}/g)) seen.add(match[0]);
    for (const word of seen) {
      const defs = owners.get(word);
      if (!defs || defs.length > 3) continue;
      for (const def of defs) {
        if (def === file) continue;
        const set = users.get(def) ?? new Set<string>();
        set.add(file);
        users.set(def, set);
      }
    }
  }
  return new Map([...users].map(([file, set]) => [file, set.size]));
}

function importTargets(text: string, lang: Lang): string[] {
  if (!lang.imports) return [];
  const out: string[] = [];
  for (const match of text.matchAll(lang.imports)) {
    const spec = match[1] ?? match[2];
    if (!spec) continue;
    // The last path or module segment, without extension: "./tools/grep.js" → "grep".
    const last = spec.split(/[/.:]+/).filter((s) => s && s !== "js" && s !== "ts" && s !== "h" && s !== "hpp").at(-1);
    if (last) out.push(last);
  }
  return out;
}

/** How many of the last 300 commits touched each file. Empty outside a git repository. */
function gitChurn(dir: string, signal: AbortSignal): Promise<Map<string, number>> {
  return new Promise((resolveChurn) => {
    execFile("git", ["-c", "core.fsmonitor=false", "log", "--no-ext-diff", "--no-textconv", "-n", "300", "--name-only", "--format=", "--relative"], { cwd: dir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 10_000, signal }, (error, stdout) => {
      const counts = new Map<string, number>();
      if (!error) for (const line of stdout.split("\n")) if (line) counts.set(line, (counts.get(line) ?? 0) + 1);
      resolveChurn(counts);
    });
  });
}

/** Pick files by score until the budget is used, then print them grouped by folder in path order. */
export function renderMap(files: readonly MapFile[], budgetChars: number): { text: string; shown: number } {
  const ranked = [...files].sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
  const chosen = new Set<string>();
  let used = 0;
  for (const f of ranked) {
    const cost = f.path.length + 4 + f.symbols.slice(0, MAX_SYMBOLS_PER_FILE).join(", ").length;
    if (used + cost > budgetChars && chosen.size > 0) continue;
    chosen.add(f.path);
    used += cost;
  }
  const byDir = new Map<string, MapFile[]>();
  for (const f of files) {
    const d = dirname(f.path);
    const list = byDir.get(d) ?? [];
    list.push(f);
    byDir.set(d, list);
  }
  const lines: string[] = [];
  for (const d of [...byDir.keys()].sort()) {
    const list = byDir.get(d)!;
    const picked = list.filter((f) => chosen.has(f.path));
    if (picked.length === 0) {
      lines.push(`${d === "." ? "." : d}/ (${list.length} files not shown)`);
      continue;
    }
    lines.push(`${d === "." ? "." : d}/`);
    for (const f of picked) {
      const syms = f.symbols.slice(0, MAX_SYMBOLS_PER_FILE);
      const more = f.symbols.length > syms.length ? `, +${f.symbols.length - syms.length}` : "";
      lines.push(`  ${basename(f.path)}${syms.length > 0 ? `: ${syms.join(", ")}${more}` : ""}`);
    }
    const rest = list.length - picked.length;
    if (rest > 0) lines.push(`  … ${rest} more`);
  }
  return { text: lines.join("\n"), shown: chosen.size };
}

export const repoMapTool: Tool<Args> = {
  name: "repo_map",
  kind: "read",
  description:
    "A map of the repository: source files grouped by folder with their top-level symbols, fitted to about 4k tokens with the most imported and most changed files first. Use it first to orient in an unfamiliar codebase; pass path to map one folder in more detail.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Folder to map; default the working directory" } },
  },
  describe(args, state) {
    const path = resolvePath(state.root, args.path ?? ".");
    const shown = displayPath(state.root, path);
    return { subject: shown, paths: [path], title: `Map ${shown}` };
  },
  async execute(args, ctx) {
    const dir = resolvePath(ctx.state.root, args.path ?? ".");
    const shown = displayPath(ctx.state.root, dir);
    const info = await stat(dir).catch(() => undefined);
    if (!info?.isDirectory()) throw new ToolError(`${shown} is not a folder.`);
    const map = await buildRepoMap(dir, ctx.signal);
    if (map.files === 0) return { content: `No source files found in ${shown}.`, details: { files: 0, shown: 0 } };
    const prefix = relative(ctx.state.root, resolve(dir));
    const head = `Repository map of ${prefix === "" ? "." : prefix.split(sep).join("/")}: ${map.files} source files, ${map.shown} shown.`;
    const tail = map.shown < map.files ? "\n\nPass path to see a folder in full." : "";
    return { content: `${head}\n\n${map.text}${tail}`, details: { files: map.files, shown: map.shown } };
  },
};
