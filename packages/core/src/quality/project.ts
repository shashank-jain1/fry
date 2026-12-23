import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { isTestFile } from "./checks.js";

/**
 * How a project is tested, type-checked, linted, formatted and built, worked out from its
 * files without a model (Phase 12 §3). Nothing here runs anything.
 */

export interface ProjectFacts {
  /** Runs all tests. */
  test?: string;
  /** Runs one test file: `{file}` stands for it. */
  testFile?: string;
  types?: string;
  lint?: string;
  build?: string;
  /** Formats files in place: `{files}` stands for them. */
  format?: string;
  /** Folders whose content is made by a program. */
  generated: string[];
}

export type FactName = "test" | "testFile" | "types" | "lint" | "build" | "format";
export const FACT_NAMES: readonly FactName[] = ["test", "testFile", "types", "lint", "build", "format"];

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};
const json = (path: string): Record<string, unknown> | undefined => {
  try {
    const v = JSON.parse(read(path) ?? "") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

function nodeFacts(root: string, facts: ProjectFacts): void {
  const pkg = json(join(root, "package.json"));
  if (!pkg) return;
  const scripts = (typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {}) as Record<string, string>;
  const deps = { ...(pkg.dependencies as object | undefined), ...(pkg.devDependencies as object | undefined) } as Record<string, string>;
  const pm = existsSync(join(root, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(root, "yarn.lock")) ? "yarn" : existsSync(join(root, "bun.lockb")) || existsSync(join(root, "bun.lock")) ? "bun" : "npm";
  const run = (script: string) => (script === "test" && pm !== "bun" ? `${pm} test` : `${pm} run ${script}`);
  const pick = (...names: string[]) => names.find((n) => typeof scripts[n] === "string");
  const test = scripts.test;
  if (test && !/no test specified/.test(test)) facts.test ??= run("test");
  const runner = `${test ?? ""} ${Object.keys(deps).join(" ")}`;
  if (/\bvitest\b/.test(runner)) facts.testFile ??= "npx vitest run {file}";
  else if (/\bjest\b/.test(runner)) facts.testFile ??= "npx jest {file}";
  else if (/\bmocha\b/.test(runner)) facts.testFile ??= "npx mocha {file}";
  else if (/\bnode\b.*--test/.test(test ?? "")) facts.testFile ??= "node --test {file}";
  const types = pick("typecheck", "type-check", "check-types", "types", "tsc", "check:types");
  if (types) facts.types ??= run(types);
  else if (existsSync(join(root, "tsconfig.json")) && (deps.typescript || existsSync(join(root, "node_modules", ".bin", "tsc")))) {
    facts.types ??= /"references"\s*:/.test(read(join(root, "tsconfig.json")) ?? "") ? "npx tsc -b --noEmit" : "npx tsc --noEmit";
  }
  const lint = pick("lint", "lint:check");
  if (lint) facts.lint ??= run(lint);
  else if (deps["@biomejs/biome"]) facts.lint ??= "npx biome lint";
  else if (deps.eslint) facts.lint ??= "npx eslint .";
  const build = pick("build", "compile");
  if (build) facts.build ??= run(build);
  if (deps["@biomejs/biome"] && (existsSync(join(root, "biome.json")) || existsSync(join(root, "biome.jsonc")))) facts.format ??= "npx biome format --write {files}";
  else if (deps.prettier) facts.format ??= "npx prettier --write {files}";
}

function pythonFacts(root: string, facts: ProjectFacts): void {
  const project = read(join(root, "pyproject.toml")) ?? "";
  const all = `${project}\n${read(join(root, "requirements.txt")) ?? ""}\n${read(join(root, "requirements-dev.txt")) ?? ""}\n${read(join(root, "setup.cfg")) ?? ""}`;
  const isPython = project !== "" || existsSync(join(root, "setup.py")) || existsSync(join(root, "requirements.txt")) || existsSync(join(root, "pytest.ini"));
  if (!isPython) return;
  const via = existsSync(join(root, "uv.lock")) ? "uv run " : existsSync(join(root, "poetry.lock")) ? "poetry run " : "";
  if (/\bpytest\b/.test(all) || existsSync(join(root, "pytest.ini")) || existsSync(join(root, "conftest.py"))) {
    facts.test ??= `${via}${via ? "pytest" : "python -m pytest"} -q`;
    facts.testFile ??= `${via}${via ? "pytest" : "python -m pytest"} -q {file}`;
  } else if (hasTests(root)) {
    facts.test ??= `${via}python -m unittest`;
  }
  if (/\bmypy\b/.test(all) || existsSync(join(root, "mypy.ini"))) facts.types ??= `${via}mypy .`;
  else if (/\bpyright\b/.test(all) || existsSync(join(root, "pyrightconfig.json"))) facts.types ??= `${via}pyright`;
  if (/\bruff\b/.test(all) || existsSync(join(root, "ruff.toml"))) {
    facts.lint ??= `${via}ruff check .`;
    facts.format ??= `${via}ruff format {files}`;
  } else if (/\bblack\b/.test(all)) facts.format ??= `${via}black -q {files}`;
}

/** Targets of a Makefile that are clearly checks. */
function makeFacts(root: string, facts: ProjectFacts): void {
  const text = read(join(root, "Makefile")) ?? read(join(root, "makefile"));
  if (!text) return;
  const targets = new Set([...text.matchAll(/^([A-Za-z][\w-]*)\s*:(?!=)/gm)].map((m) => m[1]!));
  if (targets.has("test")) facts.test ??= "make test";
  else if (targets.has("check")) facts.test ??= "make check";
  if (targets.has("typecheck")) facts.types ??= "make typecheck";
  if (targets.has("lint")) facts.lint ??= "make lint";
  if (targets.has("build")) facts.build ??= "make build";
}

function hasTests(root: string): boolean {
  for (const dir of ["", "test", "tests"]) {
    try {
      if (readdirSync(join(root, dir)).some((f) => isTestFile(f))) return true;
    } catch {
      // No such folder.
    }
  }
  return false;
}

const GENERATED = ["dist", "build", "out", "target", ".next", ".nuxt", "coverage", "generated", "__generated__", "vendor", "node_modules", ".venv", "venv"];

export function detectProject(root: string): ProjectFacts {
  const facts: ProjectFacts = { generated: GENERATED.filter((d) => existsSync(join(root, d))) };
  nodeFacts(root, facts);
  if (existsSync(join(root, "Cargo.toml"))) {
    facts.test ??= "cargo test";
    facts.types ??= "cargo check";
    facts.format ??= "rustfmt {files}";
  }
  if (existsSync(join(root, "go.mod"))) {
    facts.test ??= "go test ./...";
    facts.types ??= "go vet ./...";
    facts.format ??= "gofmt -w {files}";
  }
  pythonFacts(root, facts);
  if (existsSync(join(root, "deno.json")) || existsSync(join(root, "deno.jsonc"))) {
    facts.test ??= "deno test";
    facts.format ??= "deno fmt {files}";
  }
  makeFacts(root, facts);
  // A plain JavaScript project with test files and no script for them.
  if (!facts.test && existsSync(join(root, "package.json")) && hasTests(root)) facts.test = "node --test";
  return facts;
}

/** What the model is told: the commands, in one line. Undefined when there are none. */
export function factsNote(facts: ProjectFacts): string | undefined {
  const parts: string[] = [];
  if (facts.test) parts.push(`tests: ${facts.test}${facts.testFile ? ` (one file: ${facts.testFile.replace("{file}", "<file>")})` : ""}`);
  if (facts.types) parts.push(`types: ${facts.types}`);
  if (facts.lint) parts.push(`lint: ${facts.lint}`);
  if (facts.build) parts.push(`build: ${facts.build}`);
  return parts.length > 0 ? parts.join("; ") : undefined;
}

/** What the user corrected, kept outside the project so that a project cannot set it. An empty string: there is none. */
export class ProjectStore {
  private readonly file: string;
  constructor(dataDir: string, private readonly root: string) {
    this.file = join(dataDir, "projects", `${createHash("sha256").update(root).digest("hex").slice(0, 16)}.json`);
  }

  corrections(): Partial<Record<FactName, string>> {
    const raw = json(this.file);
    const out: Partial<Record<FactName, string>> = {};
    for (const name of FACT_NAMES) if (typeof raw?.[name] === "string") out[name] = raw[name];
    return out;
  }

  /** Set one, or with undefined go back to what the files say. */
  correct(name: FactName, command: string | undefined): void {
    const all: Record<string, string> = { ...this.corrections() };
    if (command === undefined) delete all[name];
    else all[name] = command;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify({ root: this.root, ...all }, null, 2)}\n`, { mode: 0o600 });
  }

  facts(): ProjectFacts {
    const facts = detectProject(this.root);
    for (const [name, command] of Object.entries(this.corrections()) as [FactName, string][]) {
      if (command) facts[name] = command;
      else delete facts[name];
    }
    return facts;
  }
}

const LABELS: Record<FactName, string> = { test: "Tests", testFile: "One test file", types: "Types", lint: "Lint", build: "Build", format: "Format" };

/** `/project`: shows what Fry knows, or changes it: `/project test = npm run unit`, `= none`, `= auto`. */
export function projectCommand(store: ProjectStore | undefined, arg: string): { level: "info" | "warning"; text: string } {
  if (!store) return { level: "warning", text: "Project commands are not available here." };
  const m = /^(\w+)\s*(?:=|\s)\s*(.+)$/s.exec(arg.trim());
  if (arg.trim()) {
    const name = FACT_NAMES.find((n) => n.toLowerCase() === m?.[1]?.toLowerCase());
    if (!m || !name) return { level: "warning", text: `Usage: /project, or /project <${FACT_NAMES.join("|")}> = <command | none | auto>` };
    const value = m[2]!.trim();
    store.correct(name, value === "auto" ? undefined : value === "none" ? "" : value);
  }
  const facts = store.facts();
  const fixed = store.corrections();
  const lines = FACT_NAMES.map((n) => `${LABELS[n].padEnd(14)} ${facts[n] ?? "none"}${fixed[n] !== undefined ? "  (set by you)" : ""}`);
  if (facts.generated.length > 0) lines.push(`${"Generated".padEnd(14)} ${facts.generated.join(", ")}`);
  return { level: "info", text: `${lines.join("\n")}\n\nChange one with /project test = <command>, "none" or "auto".` };
}
