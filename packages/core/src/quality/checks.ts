import { commandSegments, effectiveCommands } from "../commands.js";

/**
 * Which commands prove something about the code, and what their output says (Phase 12 §5).
 * Judged from the command and its output alone, never from what the model says about them.
 */

/** `syntax` only shows that a file parses; `run` that a program ran. Neither proves much. */
export type CheckKind = "tests" | "types" | "lint" | "build" | "syntax" | "run";

export interface CheckOutcome {
  kind: CheckKind;
  /** Undefined when the output does not tell: a pipe hid the exit code, or no test ran. */
  ok?: boolean;
  passed?: number;
  failed?: number;
  /** What it covered, when the command names it: "cart.test.ts". */
  target?: string;
  /** It ran only part of the tests: a file, a folder or a name was given. */
  part?: boolean;
  /** The folder or package it ran in, as the command says it. */
  scope?: string;
  /**
   * The line changed code before this check: it ran on what the line left behind ("after"), or on
   * something that no longer exists, because the line changed code again later ("between").
   */
  on?: "after" | "between";
}

const TEST_FILE = /(^|[/\\._-])(test|tests|spec|specs)[._-][^/\\]*$|[._-](test|spec)\.[a-z]+$|(^|[/\\])test_[^/\\]+\.py$|_test\.(go|py|rb|exs?)$/i;
const TEST_FOLDER = /(^|[/\\])(tests?|__tests__|spec)[/\\]/i;

/** Whether a file holds tests, by its name or folder. */
export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path) || (TEST_FOLDER.test(path) && isCodeFile(path));
}

const CODE = /\.(c|m)?(j|t)sx?$|\.(py|pyi|rs|go|java|kt|kts|scala|rb|php|cs|fs|vb|swift|m|mm|c|h|cc|cpp|cxx|hpp|zig|dart|ex|exs|erl|clj|cljs|hs|ml|lua|pl|pm|r|jl|sh|bash|zsh|ps1|sql|vue|svelte|astro|css|scss|sass|less|html?|graphql|proto)$/i;

/** Whether a change to a file can break something a check would find. */
export function isCodeFile(path: string): boolean {
  return CODE.test(path);
}

/** Options of package managers that take a value, before the word that says what to do. */
const PM_VALUE = new Set(["-C", "--dir", "--prefix", "--cwd", "-w", "--workspace", "-F", "--filter"]);

function kindOfScript(name: string): CheckKind | undefined {
  if (/^(t|tst|test|tests|spec)$|(^|[:._-])(test|tests|spec|e2e|unit)($|[:._-])/i.test(name)) return "tests";
  if (/^(tsc|types?|typecheck|type-check|check-types|check:types|types:check)$|type-?check/i.test(name)) return "types";
  if (/(^|[:._-])(lint|eslint|biome|stylelint)($|[:._-])/i.test(name)) return "lint";
  if (/(^|[:._-])(build|compile|bundle)($|[:._-])/i.test(name)) return "build";
  if (/^(check|verify|validate|ci)$/i.test(name)) return "tests";
  return undefined;
}

/** The kind of one simple command, wrappers already seen through. */
function kindOf(words: readonly string[]): CheckKind | undefined {
  const cmd = (words[0] ?? "").replace(/^.*[/\\]/, "").replace(/\.(cmd|exe)$/i, "");
  let args = words.slice(1);
  const first = args.find((a) => !a.startsWith("-"));
  const has = (...names: string[]) => args.some((a) => names.includes(a));
  if (has("--version", "--help", "-h") || (has("-v") && args.length === 1)) return undefined;
  switch (cmd) {
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      while (args.length > 0 && args[0]!.startsWith("-")) args = args.slice(PM_VALUE.has(args[0]!) ? 2 : 1);
      const verb = args[0];
      if (!verb) return undefined;
      if (verb === "run" || verb === "run-script") {
        const script = args.slice(1).find((a) => !a.startsWith("-"));
        return script ? kindOfScript(script) : undefined;
      }
      if (verb === "exec" || verb === "dlx" || verb === "x") return kindOf(args.slice(1).filter((a, i) => !(i === 0 && a === "--")));
      if (verb === "test" || verb === "t" || verb === "tst") return "tests";
      if (["install", "i", "add", "ci", "remove", "link", "publish", "why", "ls", "list", "outdated", "update", "init", "view"].includes(verb)) return undefined;
      return cmd === "npm" ? undefined : (kindOf(args) ?? kindOfScript(verb));
    }
    case "npx":
    case "bunx": {
      const rest = [...args];
      while (rest[0]?.startsWith("-")) rest.splice(0, rest[0] === "-p" || rest[0] === "--package" ? 2 : 1);
      return kindOf(rest);
    }
    case "node":
    case "tsx":
    case "ts-node":
    case "deno": {
      if (has("--test") || (cmd === "deno" && first === "test")) return "tests";
      if (has("--check", "-c")) return "syntax";
      if (cmd === "deno" && first === "check") return "types";
      if (cmd === "deno" && first === "lint") return "lint";
      if (first && isTestFile(first)) return "tests";
      if (first && /(^|[/\\])(tsc|vitest|jest|mocha|eslint)(\.[cm]?js)?$/.test(first)) return kindOf([first.replace(/^.*[/\\]/, "").replace(/\.[cm]?js$/, ""), ...args.slice(args.indexOf(first) + 1)]);
      // A one-liner of the model's own shows what the model wrote it to show.
      return first && !has("-e", "--eval", "-p", "--print", "-pe") ? "run" : undefined;
    }
    case "python":
    case "python3":
    case "py": {
      const m = args.indexOf("-m");
      if (m >= 0) {
        const mod = args[m + 1] ?? "";
        if (/^(pytest|unittest|nose2?|tox|nox|doctest)$/.test(mod)) return "tests";
        if (/^(mypy|pyright)$/.test(mod)) return "types";
        if (/^(py_compile|compileall)$/.test(mod)) return "syntax";
        if (/^(ruff|flake8|pylint)$/.test(mod)) return "lint";
        return "run";
      }
      if (first && isTestFile(first)) return "tests";
      return first && !has("-c") ? "run" : undefined;
    }
    case "vitest":
    case "jest":
    case "mocha":
    case "ava":
    case "tap":
    case "pytest":
    case "py.test":
    case "tox":
    case "nox":
    case "rspec":
    case "phpunit":
    case "ctest":
    case "playwright":
    case "cypress":
    case "karma":
      return first === "init" || first === "install" || first === "list" ? undefined : "tests";
    case "tsc":
    case "vue-tsc":
    case "mypy":
    case "pyright":
    case "pytype":
    case "flow":
      return has("--init") ? undefined : "types";
    case "eslint":
    case "biome":
    case "ruff":
    case "flake8":
    case "pylint":
    case "golangci-lint":
    case "shellcheck":
    case "stylelint":
    case "oxlint":
    case "rubocop":
      return first === "format" ? undefined : "lint";
    case "go":
      return first === "test" ? "tests" : first === "vet" ? "types" : first === "build" ? "build" : first === "run" ? "run" : undefined;
    case "cargo":
      return first === "test" || first === "nextest" ? "tests" : first === "check" ? "types" : first === "clippy" ? "lint" : first === "build" ? "build" : first === "run" ? "run" : undefined;
    case "dotnet":
    case "swift":
    case "mix":
    case "zig":
    case "flutter":
    case "dart":
      return first === "test" ? "tests" : first === "build" ? "build" : first === "run" ? "run" : undefined;
    case "gradle":
    case "gradlew":
    case "mvn":
    case "mvnw":
    case "sbt":
      return args.some((a) => /(^|:)(test|check|verify)$/i.test(a)) ? "tests" : args.some((a) => /(^|:)(build|compile|package|assemble)/i.test(a)) ? "build" : undefined;
    case "make":
    case "just":
    case "task":
    case "rake":
    case "composer":
      return first ? kindOfScript(first === "run" ? (args[args.indexOf(first) + 1] ?? "") : first) : cmd === "make" ? "build" : undefined;
    default:
      return undefined;
  }
}

interface FoundCheck {
  kind: CheckKind;
  words: string[];
  scope?: string;
  /** Which code it ran on, when the line itself changes code; see `CheckOutcome.on`. */
  on?: "after" | "between";
  /** It ran while the old code was put back for a moment, to show that a test fails without the change. */
  old: boolean;
}

/** Where a command says it runs: `cd web && …`, `--filter app`. */
function scopeOf(words: readonly string[]): string | undefined {
  const at = words.findIndex((w) => PM_VALUE.has(w) || w === "--manifest-path");
  if (at >= 0) return words[at + 1];
  return words.map((w) => /^--(?:dir|prefix|cwd|workspace|filter)=(.+)/.exec(w)?.[1]).find((v) => v);
}

/** `S=/tmp/copy; cd $S/x` → `/tmp/copy/x`; a variable the line does not set stays as it is. */
function withVariables(word: string, command: string): string {
  let out = word;
  for (let i = 0; i < 3 && out.includes("$"); i++) {
    out = out.replace(/\$\{?(\w+)\}?/g, (all, name: string) => {
      const set = new RegExp(`(?:^|[\\s;&(])${name}=(?:"([^"]*)"|'([^']*)'|([^\\s;&)]*))`).exec(command);
      return set ? (set[1] ?? set[2] ?? set[3] ?? "") : all;
    });
  }
  return out;
}

const GIT_WRITES = new Set(["checkout", "restore", "stash", "apply", "reset", "revert", "merge", "pull", "clean", "cherry-pick", "rebase", "switch"]);

/** Whether a command changes code here for certain, or may (a script that is run inline). `at`: a path as the project sees it, undefined when it is elsewhere. */
function changesCode(words: readonly string[], outputTo: string | undefined, at: (path: string) => string | undefined): "yes" | "maybe" | undefined {
  const [cmd, ...args] = words;
  const plain = args.filter((a) => !a.startsWith("-"));
  const code = (paths: readonly string[]) => paths.some((p) => isCodeFile(p) && at(p) !== undefined);
  if (outputTo !== undefined && code([outputTo])) return "yes";
  if (cmd === "cp") {
    const to = plain.at(-1) ?? "";
    return code([to]) || (!/\.\w+$/.test(to) && at(to) !== undefined && plain.slice(0, -1).some(isCodeFile)) ? "yes" : undefined;
  }
  if (cmd === "mv" || cmd === "rm" || cmd === "tee") return code(plain) ? "yes" : undefined;
  if ((cmd === "sed" || cmd === "perl") && args.some((a) => /^-\w*i/.test(a) || a.startsWith("--in-place"))) return code(plain) ? "yes" : undefined;
  if (cmd === "patch") return "yes";
  if (cmd === "git") return at(".") !== undefined && GIT_WRITES.has(plain[0] ?? "") && !["list", "show", "drop"].includes(plain[1] ?? "") ? "yes" : undefined;
  if (/^(python\d?(\.\d+)?|node|ruby|perl)$/.test(cmd ?? "") && (plain.length === 0 || args.some((a) => /^-[ecp]$/.test(a)))) return "maybe";
  return undefined;
}

/** Every check in a command line, those of the old code too. `inside`: whether a path belongs to the project. */
function findChecks(command: string, inside: (path: string) => boolean = () => true): FoundCheck[] {
  const out: FoundCheck[] = [];
  let changed = false;
  let folder: string | undefined;
  let old = false;
  const at = (path: string) => {
    const to = withVariables(path, command);
    const full = /^[~$/]|^[A-Za-z]:/.test(to) || !folder ? to : `${folder}/${to}`;
    return inside(full) ? full : undefined;
  };
  for (const { words, outputTo } of effectiveCommands(command)) {
    const [cmd, ...args] = words;
    const writes = changesCode(words, outputTo, at);
    if (writes) changed = true;
    // What was run on code that this command has changed since says nothing any more. Before any change, the start of the line stands for it.
    if (writes === "yes") for (const c of out) if (c.on === "after") c.on = "between";
    if (cmd === "cd") {
      const to = withVariables(args.find((a) => !a.startsWith("-")) ?? "~", command);
      folder = /^[~$/]|^[A-Za-z]:/.test(to) || !folder ? to : `${folder}/${to}`;
    }
    if (cmd === "git") {
      const verb = args.find((a) => !a.startsWith("-"));
      const next = args[args.indexOf(verb ?? "") + 1];
      if (verb === "stash") old = next === "pop" || next === "apply" ? false : !["list", "show", "drop", "clear"].includes(next ?? "") || old;
      else if (verb === "show" && args.some((a) => /^[^-].*:./.test(a))) old = true;
      else if (verb === "checkout" || verb === "restore" || verb === "worktree") old = true;
    } else if (cmd === "cp" || cmd === "mv") old = false;
    const kind = kindOf(words);
    if (!kind) continue;
    const scope = scopeOf(words) ?? folder;
    out.push({ kind, words, old, ...(changed ? { on: "after" as const } : {}), ...(scope ? { scope } : {}) });
  }
  return out;
}

/** The checks a command line runs, in order. */
export function checksIn(command: string): { kind: CheckKind; words: string[] }[] {
  return findChecks(command).filter((c) => !c.old);
}

/** Whether the exit code of the whole line is the check's own: nothing after it can hide a failure. */
function codeTells(command: string, words: readonly string[]): boolean {
  const pipefail = /\bset\s+-[a-z]*o?\s*pipefail\b/.test(command);
  const segments = commandSegments(command);
  const text = words.join(" ");
  const at = segments.findIndex((s) => s.words.join(" ").includes(text));
  if (at < 0) return segments.length <= 1;
  // Piped onwards, the code is the last command's.
  if (!pipefail && segments.some((s) => s.pipedFrom === at)) return false;
  const start = command.indexOf(words[0]!);
  // Turned round with `!`, or run inside another command.
  if (/(^|[;&|(\s])!\s+[^;&|]*$/.test(command.slice(0, start)) || /\$\([^)]*$|`[^`]*$/.test(command.slice(0, start))) return false;
  const after = segments.slice(at + 1);
  if (after.length === 0) return true;
  // `a && b`: a failure of a ends the line. With `;` or `||` it does not.
  const rest = command.slice(start).trim();
  return !/;|\|\||\n|&/.test(rest.replace(/&&|\d?>&\d|&>/g, " "));
}

const first = (text: string, re: RegExp): number | undefined => {
  const m = re.exec(text);
  return m ? Number(m[1]) : undefined;
};

export interface TestCounts {
  passed: number;
  /** Undefined when the line that would say it was filtered out. */
  failed?: number;
}

/** Each summary a test runner printed, in order. Files that did not load and cancelled tests count as failed. */
export function testSummaries(output: string): TestCounts[] {
  const text = output.replace(/\u001b\[[0-9;]*m/g, "");
  const found: { at: number; counts: TestCounts }[] = [];
  const add = (at: number, passed: number, failed: number | undefined) => found.push({ at, counts: { passed, ...(failed !== undefined ? { failed } : {}) } });
  // node:test, spec and tap reporters: a line for each number.
  const node = [...text.matchAll(/^(?:ℹ|#) (pass|fail|cancelled) (\d+)\s*$/gm)];
  for (let i = 0; i < node.length; i++) {
    if (node[i]![1] !== "pass") continue;
    let failed: number | undefined;
    for (let j = i + 1; j < node.length && node[j]![1] !== "pass"; j++) failed = (failed ?? 0) + Number(node[j]![2]);
    add(node[i]!.index, Number(node[i]![2]), failed);
  }
  // vitest ("Tests  1 failed | 12 passed (13)"), jest ("Tests: 1 failed, 12 passed, 13 total"), each after a line about files.
  let files = 0;
  for (const m of text.matchAll(/^\s*(Test Files|Test Suites:|Tests:?)\s+(.*(?:passed|failed|skipped|todo|no tests|total).*)$/gm)) {
    const failed = first(m[2]!, /(\d+) failed/) ?? 0;
    if (m[1]!.startsWith("Test ")) files = failed;
    else {
      add(m.index, first(m[2]!, /(\d+) passed/) ?? 0, Math.max(failed, files));
      files = 0;
    }
  }
  // pytest ("== 2 failed, 5 passed in 0.12s ==").
  for (const m of text.matchAll(/^=*\s*((?:\d+ [a-z]+,? ?)+) in [\d.]+s/gm)) add(m.index, first(m[1]!, /(\d+) passed/) ?? 0, (first(m[1]!, /(\d+) failed/) ?? 0) + (first(m[1]!, /(\d+) errors?/) ?? 0));
  // unittest.
  for (const m of text.matchAll(/^Ran (\d+) tests? in .*\n+(OK|FAILED(?: \((.*)\))?)?/gm)) {
    const failed = m[3] ? (first(m[3], /failures=(\d+)/) ?? 0) + (first(m[3], /errors=(\d+)/) ?? 0) : m[2] === "OK" || m[2]?.startsWith("OK") ? 0 : undefined;
    add(m.index, Math.max(0, Number(m[1]) - (failed ?? 0)), failed);
  }
  // cargo: one for each crate.
  for (const m of text.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed/gm)) add(m.index, Number(m[1]), Number(m[2]));
  // mocha says nothing about failures when there are none.
  for (const m of text.matchAll(/^\s*(\d+) passing\b.*$/gm)) add(m.index, Number(m[1]), first(text.slice(m.index), /^\s*(\d+) failing\b/m) ?? 0);
  // go -v counts tests, plain go counts packages.
  const goPass = [...text.matchAll(/^\s*--- PASS:/gm)].length;
  const goFail = [...text.matchAll(/^\s*--- FAIL:|^FAIL\s+\S+.*\[(?:build|setup) failed\]/gm)].length;
  if (goPass + goFail > 0) add(0, goPass, goFail);
  // rspec.
  for (const m of text.matchAll(/(\d+) examples?, (\d+) failures?/g)) add(m.index, Number(m[1]) - Number(m[2]), Number(m[2]));
  return found.sort((a, b) => a.at - b.at).map((f) => f.counts);
}

function total(all: readonly TestCounts[]): TestCounts | undefined {
  if (all.length === 0) return undefined;
  const failed = all.some((c) => c.failed) || all.every((c) => c.failed !== undefined) ? all.reduce((n, c) => n + (c.failed ?? 0), 0) : undefined;
  return { passed: all.reduce((n, c) => n + c.passed, 0), ...(failed !== undefined ? { failed } : {}) };
}

/** Passed and failed tests over everything a command printed. */
export function testCounts(output: string): Partial<TestCounts> {
  return total(testSummaries(output)) ?? {};
}

const NO_TESTS = /no tests? (?:files? )?(?:were )?(?:found|ran|to run)|no test files|collected 0 items|ran 0 tests|\b0 passing\b/i;

/** The command itself did not work: nothing ran, so nothing failed either. */
const NOT_RUN = /No module named|command not found|not recognized as|Missing script|ERR_PNPM_NO_SCRIPT|Could not find '|Cannot find module '[^']*[/\\](?:tests?|__tests__|spec)[/\\]?'|unrecognized arguments|[Uu]nknown (?:option|argument)|file or directory not found|could not determine executable/;

/** The test files a command names, for the line under the reply. */
function targetOf(words: readonly string[]): string | undefined {
  const files = words.slice(1).filter((w) => !w.startsWith("-") && isTestFile(w) && !/[*{]/.test(w)).map((w) => w.replace(/^.*[/\\]/, ""));
  return files.length === 1 ? files[0] : files.length > 1 ? `${files.length} files` : undefined;
}

/** Whether a test command names a part of the tests. */
function isPart(words: readonly string[]): boolean {
  return targetOf(words) !== undefined || words.slice(1).some((w) => /^(-t|-k|-g|-run|--run|--grep|--filter|--testNamePattern|--test-name-pattern|--testPathPattern)(=|$)/.test(w) && w !== "--run") || words.slice(1).some((w) => !/^-|^(\.\/)?\.\.\.$|node_modules/.test(w) && /[/\\]/.test(w));
}

/** What each check in a finished command says. `exitCode` null: it was stopped, or is not known. */
export function checkOutcomes(command: string, output: string, exitCode: number | null, inside?: (path: string) => boolean): CheckOutcome[] {
  const found = findChecks(command, inside);
  const summaries = testSummaries(output);
  const suites = found.filter((f) => f.kind === "tests");
  // One summary for each run: each has its own. Otherwise they can only be judged together.
  const own = suites.length > 1 && summaries.length === suites.length;
  const mixed = suites.length > 1 && !own && suites.some((s) => s.old);
  const segments = commandSegments(command).length;
  return found.flatMap((check): CheckOutcome[] => {
    const { kind, words, scope, on } = check;
    // A run of the old code says nothing about the new.
    if (check.old) return [];
    const target = kind === "tests" ? targetOf(words) : undefined;
    const base: CheckOutcome = { kind, ...(target ? { target } : {}), ...(kind === "tests" && isPart(words) ? { part: true } : {}), ...(scope ? { scope } : {}), ...(on ? { on } : {}) };
    const tells = codeTells(command, words);
    if (kind === "tests") {
      if (mixed) return [base];
      const counts = own ? summaries[suites.indexOf(check)] : total(summaries);
      // `node --test test/` takes the folder for a file that cannot be loaded: one failure, no test.
      const folder = counts?.passed === 0 && counts.failed === 1 && /(^|[/\\])node$/.test(words[0]!) && words.slice(1).some((w) => !w.startsWith("-") && !/\.\w+$|[*{]/.test(w));
      if (counts?.failed) return [folder || (counts.passed === 0 && NOT_RUN.test(output)) ? base : { ...base, ...counts, ok: false }];
      const failedOnly = exitCode !== 0 && exitCode !== null && tells;
      if (!counts) {
        if (NOT_RUN.test(output) || NO_TESTS.test(output)) return [base];
        return [failedOnly ? { ...base, ok: false } : exitCode === 0 && tells ? { ...base, ok: true } : base];
      }
      // Nothing ran, so nothing is proven, whatever the exit code says.
      if (counts.passed === 0) return [base];
      // Every test passed, and the line failed: the runner's own doing (coverage) only when it stood alone.
      if (failedOnly && segments === 1) return [{ ...base, ...counts, ok: false }];
      if (counts.failed === undefined && !(exitCode === 0 && tells)) return [{ ...base, ...counts }];
      return [{ ...base, ...counts, ok: true }];
    }
    if (exitCode === null) return [base];
    // The exit code may be lost in a pipe or belong to another command: a clear error counts all the same.
    if (/\berror TS\d+|^error(\[E\d+\])?:|: error:|✖ \d+ problems? \([1-9]/m.test(output)) return [{ ...base, ok: false }];
    if (!tells || (exitCode !== 0 && (segments > 1 || NOT_RUN.test(output)))) return [base];
    return [{ ...base, ok: exitCode === 0 }];
  });
}
