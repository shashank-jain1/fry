import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  admitsFailure,
  admitsUnchecked,
  checkOutcomes,
  checksIn,
  Checkpoints,
  createHookRunner,
  detectProject,
  errorKey,
  EventLog,
  Evidence,
  factsNote,
  isTestFile,
  newProblems,
  parseProblems,
  parseQuality,
  profileFor,
  ProjectStore,
  projectCommand,
  projectConversation,
  proofLine,
  QuickChecks,
  receiptText,
  Redactor,
  sendBackText,
  Session,
  type SessionOptions,
  StuckWatch,
  weakening,
} from "../src/index.js";
import { bashPath } from "../src/windows.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

const temp = () => mkdtempSync(join(tmpdir(), "fry-quality-"));
/** A folder as a command line has it: in Git Bash a bare backslash is lost. */
const posix = (path: string) => path.replaceAll("\\", "/");
const kinds = (c: string) => checksIn(c).map((k) => k.kind);

describe("what counts as a check", () => {
  it.each([
    ["npm test", ["tests"]],
    ["npm run test:unit -- --silent", ["tests"]],
    ["cd web && pnpm --filter app test", ["tests"]],
    ["pnpm exec vitest run a.test.ts", ["tests"]],
    ["npx tsc --noEmit && npx eslint .", ["types", "lint"]],
    ["CI=1 timeout 60 yarn jest", ["tests"]],
    ["node --test 2>&1 | tail -20", ["tests"]],
    ["python -m pytest -q", ["tests"]],
    ["node src/cart.test.js", ["tests"]],
    ["go vet ./... ; go test ./...", ["types", "tests"]],
    ["cargo clippy", ["lint"]],
    ["make check", ["tests"]],
    ["node cli.mjs --shout", ["run"]],
    ["node -p 1", []],
    ["python3 -c \"open('a.py','w')\"", []],
    ["npm test && git stash -q && npm test; git stash pop", ["tests"]],
    ["git show HEAD:src/a.js > src/a.js; npm test; cp /tmp/a.js src/a.js", []],
    ["node --check a.mjs", ["syntax"]],
    ["npm install", []],
    ["npm run dev", []],
    ["cat test.log", []],
    ["git commit -m 'npm test'", []],
    ["vitest --version", []],
    ["echo npm test", []],
  ])("%s", (command, want) => expect(kinds(command)).toEqual(want));

  it("reads what the runners say", () => {
    const one = (command: string, output: string, code: number | null) => checkOutcomes(command, output, code)[0];
    expect(one("npx vitest run", " Test Files  1 failed | 2 passed (3)\n      Tests  1 failed | 12 passed (13)", 1)).toMatchObject({ ok: false, passed: 12, failed: 1 });
    expect(one("npx jest", "Tests:       2 skipped, 9 passed, 11 total", 0)).toMatchObject({ ok: true, passed: 9, failed: 0 });
    expect(one("node --test", "ℹ tests 3\nℹ pass 3\nℹ fail 0", 0)).toMatchObject({ ok: true, passed: 3 });
    expect(one("pytest", "===== 2 failed, 5 passed in 0.12s =====", 1)).toMatchObject({ ok: false, passed: 5, failed: 2 });
    expect(one("cargo test", "test result: ok. 4 passed; 0 failed; 0 ignored\ntest result: ok. 2 passed; 0 failed;", 0)).toMatchObject({ ok: true, passed: 6 });
    expect(one("python -m unittest", "Ran 5 tests in 0.1s\n\nFAILED (failures=1, errors=1)", 1)).toMatchObject({ ok: false, passed: 3, failed: 2 });
    expect(one("npx mocha", "  7 passing (12ms)\n", 0)).toMatchObject({ ok: true, passed: 7 });
  });

  it("is not fooled by a hidden exit code or a run without tests", () => {
    const ok = (command: string, output: string, code: number | null) => checkOutcomes(command, output, code)[0]?.ok;
    expect(ok("npm test | tail -5", "ℹ pass 3\nℹ fail 1", 0)).toBe(false);
    expect(ok("npm test | tail -5", "something", 0)).toBeUndefined();
    expect(ok("npm test || true", "something", 0)).toBeUndefined();
    expect(ok("npm test; echo done", "done", 0)).toBeUndefined();
    expect(ok("npm test 2>&1", "fine", 0)).toBe(true);
    expect(ok("npm test && echo done", "done", 0)).toBe(true);
    expect(ok("node --test", "ℹ tests 0\nℹ pass 0\nℹ fail 0", 0)).toBeUndefined();
    expect(ok("npx vitest run x", "No test files found, exiting with code 0", 0)).toBeUndefined();
    expect(ok("npx tsc --noEmit | head", "a.ts(1,2): error TS2339: no", 0)).toBe(false);
    expect(ok("npx tsc --noEmit | head", "", 0)).toBeUndefined();
    expect(ok("npm test", "", null)).toBeUndefined();
  });

  it("counts what the runners call failed, all of it", () => {
    const ok = (command: string, output: string, code: number | null = 0) => checkOutcomes(command, output, code)[0]?.ok;
    expect(ok("npx vitest run 2>&1 | tail -30", " Test Files  1 failed | 1 passed (2)\n      Tests  1 passed (1)")).toBe(false);
    expect(ok("npx jest | tail", "Test Suites: 1 failed, 1 passed, 2 total\nTests:       3 passed, 3 total")).toBe(false);
    expect(ok("node --test | tail", "ℹ pass 2\nℹ fail 0\nℹ cancelled 1")).toBe(false);
    expect(ok("npm test | grep pass", "ℹ pass 2")).toBeUndefined();
    expect(ok("set -o pipefail; npx tsc --noEmit | head; echo done", "a.ts(1,1): error TS1: x\ndone")).toBe(false);
    expect(ok("! npm test", "", 0)).toBeUndefined();
    expect(ok('echo "$(go test ./...)"', "ok", 0)).toBeUndefined();
    // Two runs: each has its own summary.
    const two = checkOutcomes("npx vitest run a.test.ts; npx vitest run b.test.ts", " Test Files  1 failed (1)\n Tests  1 failed (1)\n Test Files  1 passed (1)\n Tests  4 passed (4)", 0);
    expect(two.map((c) => [c.target, c.ok])).toEqual([["a.test.ts", false], ["b.test.ts", true]]);
  });

  it("tells a run of the old code from one of the new", () => {
    const out = checkOutcomes("npm test 2>&1 | tail; git stash -q -- src; npm test | tail; git stash pop", "ℹ pass 8\nℹ fail 0\n---\nℹ pass 7\nℹ fail 1", 0);
    expect(out).toEqual([{ kind: "tests", ok: true, passed: 8, failed: 0 }]);
    // Which summary is whose cannot be told: no claim either way.
    expect(checkOutcomes("npm test | grep x; git stash; npm test; git stash pop", "ℹ pass 7\nℹ fail 1", 0)[0]?.ok).toBeUndefined();
  });

  it("does not call a command that never worked a failed test", () => {
    const ok = (command: string, output: string, code: number) => checkOutcomes(command, output, code)[0]?.ok;
    expect(ok("python -m pytest", "/usr/bin/python: No module named pytest", 1)).toBeUndefined();
    expect(ok("npx vitest run nope.test.ts", "No test files found, exiting with code 1", 1)).toBeUndefined();
    expect(ok("node --test test/", "Error: Cannot find module '/p/test'\nℹ pass 0\nℹ fail 1", 1)).toBeUndefined();
    expect(ok("node --test test/ | tail -9", "✖ test (31ms)\nℹ pass 0\nℹ fail 1", 0)).toBeUndefined();
    expect(ok("node --test test/a.test.js", "✖ adds\nℹ pass 0\nℹ fail 1", 1)).toBe(false);
    expect(ok("npx vitest run && grep -n TODO a.ts", " Tests  12 passed (12)", 1)).toBe(true);
    expect(ok("npx vitest run --coverage", " Tests  12 passed (12)\nERROR: Coverage below 80%", 1)).toBe(false);
  });

  it("knows test files", () => {
    for (const p of ["a.test.ts", "src/__tests__/a.js", "tests/helper.py", "test_a.py", "pkg/a_test.go", "spec/a_spec.rb"]) expect(isTestFile(p), p).toBe(true);
    for (const p of ["src/latest.ts", "contest.py", "src/testing.md", "attest/a.ts"]) expect(isTestFile(p), p).toBe(false);
  });
});

describe("the project's commands", () => {
  it("come from its files", () => {
    const dir = temp();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run", typecheck: "tsc --noEmit" }, devDependencies: { vitest: "4", prettier: "3" } }));
    writeFileSync(join(dir, "pnpm-lock.yaml"), "");
    mkdirSync(join(dir, "dist"));
    const facts = detectProject(dir);
    expect(facts).toEqual({ test: "pnpm test", testFile: "npx vitest run {file}", types: "pnpm run typecheck", format: "npx prettier --write {files}", generated: ["dist"] });
    expect(factsNote(facts)).toBe("tests: pnpm test (one file: npx vitest run <file>); types: pnpm run typecheck");
    expect(factsNote(detectProject(temp()))).toBeUndefined();
  });

  it("knows Python, Go, Rust and make, and npm's placeholder", () => {
    const of = (files: Record<string, string>) => {
      const dir = temp();
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      return detectProject(dir);
    };
    expect(of({ "pyproject.toml": "[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]" })).toMatchObject({ test: "python -m pytest -q", types: "mypy .", lint: "ruff check ." });
    expect(of({ "go.mod": "module x" })).toMatchObject({ test: "go test ./...", types: "go vet ./..." });
    expect(of({ "Cargo.toml": "" })).toMatchObject({ test: "cargo test", types: "cargo check" });
    expect(of({ Makefile: "test:\n\tgo\nlint: x\nCC := gcc\n" })).toMatchObject({ test: "make test", lint: "make lint" });
    expect(of({ "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }).test).toBeUndefined();
  });

  it("can be corrected, and put back", () => {
    const dir = temp();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "jest" } }));
    const store = new ProjectStore(temp(), dir);
    expect(store.facts().test).toBe("npm test");
    expect(projectCommand(store, "test = make unit -j4").text).toContain("make unit -j4  (set by you)");
    expect(store.facts().test).toBe("make unit -j4");
    projectCommand(store, "test = none");
    expect(store.facts().test).toBeUndefined();
    projectCommand(store, "test = auto");
    expect(store.facts().test).toBe("npm test");
    expect(projectCommand(store, "nonsense").level).toBe("warning");
  });
});

describe("the record of evidence", () => {
  const facts = { test: "npm test", generated: [] };
  const project = () => {
    const dir = temp();
    writeFileSync(join(dir, "a.js"), "one\ntwo\n");
    return dir;
  };
  const edit = (e: Evidence, dir: string, name: string, text: string) => {
    e.willChange(join(dir, name));
    writeFileSync(join(dir, name), text);
    e.changed(join(dir, name));
  };

  const run = async (e: Evidence, command: string, output: string, code: number, during?: () => void) => {
    const mark = await e.mark();
    during?.();
    return e.command(command, output, code, "model", mark, await e.mark());
  };
  const PASS = "ℹ pass 4\nℹ fail 0";

  it("counts a check only when nothing changed after it", async () => {
    const dir = project();
    const e = new Evidence(dir);
    edit(e, dir, "a.js", "one\nthree\nfour\n");
    expect((await e.proof(facts)).verdict).toBe("unchecked");
    await run(e, "npm test", PASS, 0);
    const good = await e.proof(facts);
    expect(good).toMatchObject({ verdict: "checked", added: 2, removed: 1 });
    expect(proofLine(good)).toEqual({ tone: "good", text: "✓ checked: 4 tests · 1 file, +2 −1" });
    edit(e, dir, "a.js", "one\nfive\n");
    expect((await e.proof(facts)).verdict).toBe("stale");
    // Back to what was tested: the test speaks for it again.
    edit(e, dir, "a.js", "one\nthree\nfour\n");
    expect((await e.proof(facts)).verdict).toBe("checked");
    await run(e, "npm test", "ℹ pass 3\nℹ fail 1", 1);
    const bad = await e.proof(facts);
    expect(proofLine(bad)?.text).toMatch(/^✗ failing: 1 test/);
    expect(receiptText(bad)).toContain("✗ npm test  (3 passed, 1 failed)");
  });

  it("takes the code as it was when the check started", async () => {
    const dir = project();
    const e = new Evidence(dir);
    edit(e, dir, "a.js", "x\n");
    await run(e, "npm test", PASS, 0, () => edit(e, dir, "a.js", "broken\n"));
    expect((await e.proof(facts)).verdict).toBe("stale");
  });

  it("lets the whole suite take back a failure, but not a part of it or another folder's", async () => {
    const dir = project();
    const e = new Evidence(dir);
    edit(e, dir, "a.js", "x\n");
    await run(e, "node --test a.test.js", "ℹ pass 0\nℹ fail 1", 1);
    await run(e, "node --test b.test.js", "ℹ pass 9\nℹ fail 0", 0);
    await run(e, "cd web && npm test", "ℹ pass 9\nℹ fail 0", 0);
    expect((await e.proof(facts)).verdict).toBe("failed");
    await run(e, `cd ${posix(dir)} && npm test`, PASS, 0);
    expect((await e.proof(facts)).verdict).toBe("checked");
  });


  it("knows which code was checked when the line itself changes code", async () => {
    const dir = project();
    const FAIL = "ℹ pass 3\nℹ fail 1";
    const after = async (command: string, output: string, during: string) => {
      writeFileSync(join(dir, "a.js"), "one\ntwo\n");
      const e = new Evidence(dir);
      edit(e, dir, "a.js", "start\n");
      await run(e, command, output, 0, () => writeFileSync(join(dir, "a.js"), during));
      return (await e.proof(facts)).verdict;
    };
    // Changed, then checked: it speaks for what is there now.
    for (const c of ["cp /tmp/new.js a.js && npm test", "cat > a.js <<'EOF'\nx\nEOF\nnpm test", "sed -i s/a/b/ a.js; npm test", "python3 - <<'EOF'\nopen('a.js','w')\nEOF\nnpm test", "cat > a.js <<'EOF'\nx\nEOF\nnpm test; rm /tmp/other.js", `cp /tmp/n.js ${dir}/a.js; npm test > out.log; cat out.log`]) {
      expect(await after(c, PASS, "new\n"), c).toBe("checked");
      expect(await after(c, FAIL, "new\n"), c).toBe("failed");
    }
    // Checked, then changed: it speaks for what was there before.
    for (const c of ["npm test; sed -i s/a/b/ a.js", "npm test; git checkout -- a.js"]) expect(await after(c, PASS, "new\n"), c).toBe("stale");
    // Broken on purpose, checked, put back: neither.
    for (const c of ["sed -i s/a/b/ a.js; npm test; cp /tmp/a.js a.js", "cp a.js a.bak; echo x > a.js; npm test; mv a.bak a.js"]) expect(await after(c, FAIL, "start\n"), c).toBe("unchecked");
    // A script written elsewhere changes nothing here.
    expect(await after("npm test; cat > /tmp/x/check.mjs <<'EOF'\nx\nEOF\nnode /tmp/x/check.mjs", PASS, "start\n")).toBe("checked");
  });

  it("does not count what was run on a copy somewhere else", async () => {
    const copy = posix(temp());
    const after = async (command: (dir: string) => string) => {
      const dir = project();
      const e = new Evidence(dir);
      edit(e, dir, "a.js", "x\n");
      await run(e, "npm test", PASS, 0);
      await run(e, command(posix(dir)), "ℹ pass 3\nℹ fail 1", 1);
      return (await e.proof(facts)).verdict;
    };
    for (const c of [`cd ${copy} && npm test`, `S=${copy}/m; mkdir -p $S && cd $S && npm test`, 'cd "$SOMEWHERE" && npm test', "cd ~/old && npm test", `cd ${copy} && cd sub && npm test`]) expect(await after(() => c), c).toBe("checked");
    // Here, below or above is the project itself.
    const own = [(d: string) => `cd ${d} && npm test`, (d: string) => `cd ${bashPath(d)} && npm test`, (d: string) => `D=${d}; cd "$D" && npm test`, () => "cd .. && npm test", () => "cd web && npm test", () => 'cd "$(git rev-parse --show-toplevel)" && npm test'];
    for (const c of own) expect(await after(c), c("…")).toBe("failed");
  });

  it("notices what a command changed, removed or put back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-quality-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    for (const f of ["a.js", "b.js"]) writeFileSync(join(dir, f), "1;\n");
    const store = new Checkpoints({ workspace: dir, storeDir: temp() });
    const from = (await store.snapshot("before turn"))!.id;
    const e = () => new Evidence(dir, { changes: () => store.stat(from), text: (p) => store.fileAt(from, p) });
    const verdict = async (after: () => void) => {
      writeFileSync(join(dir, "a.js"), "2;\n");
      writeFileSync(join(dir, "b.js"), "1;\n");
      const one = e();
      await run(one, "npm test", PASS, 0);
      expect((await one.proof(facts)).verdict).toBe("checked");
      after();
      return (await one.proof(facts)).verdict;
    };
    expect(await verdict(() => writeFileSync(join(dir, "b.js"), "sed\n"))).toBe("stale");
    expect(await verdict(() => rmSync(join(dir, "b.js")))).toBe("stale");
    expect(await verdict(() => renameSync(join(dir, "a.js"), join(dir, "z.js")))).toBe("stale");
    expect(await store.fileAt(from, "a.js")).toBe("1;\n");
    expect(await store.fileAt(from, "none.js")).toBeUndefined();
  });

  it("does not hold Fry's formatter against a check", async () => {
    const dir = project();
    const e = new Evidence(dir);
    edit(e, dir, "a.js", "x\n");
    await run(e, "npm test", PASS, 0);
    await e.format(["a.js"], async () => writeFileSync(join(dir, "a.js"), "x;\n"));
    expect((await e.proof(facts)).verdict).toBe("checked");
  });

  it("wants tests where there are tests, and takes less where there are none", async () => {
    const dir = project();
    const e = new Evidence(dir);
    edit(e, dir, "a.js", "x\n");
    await run(e, "npx tsc --noEmit", "", 0);
    expect((await e.proof(facts)).verdict).toBe("unchecked");
    expect(proofLine(await e.proof(facts))?.text).toContain("tests not run, only types");
    expect((await e.proof({ types: "npx tsc --noEmit", generated: [] })).verdict).toBe("checked");
    expect((await new Evidence(dir).proof(facts)).verdict).toBe("no-code");
  });

  it("leaves documents alone", async () => {
    const dir = project();
    const e = new Evidence(dir);
    edit(e, dir, "README.md", "hello\n");
    const proof = await e.proof(facts);
    expect(proof.verdict).toBe("no-code");
    expect(proofLine(proof)).toBeUndefined();
    expect(receiptText(proof)).toContain("A README.md");
    expect(sendBackText(proof, "Done.", facts)).toBeUndefined();
  });

  it("says when tests were made to check less", async () => {
    const before = 'it("a", () => { expect(x).toBe(1); expect(y).toBe(2); });\nit("b", () => { expect(z).toBe(3); });\n';
    expect(weakening(before, before.split("\n")[0]!)).toBe("1 test removed");
    expect(weakening(before, before.replace('it("b"', 'it.skip("b"'))).toBe("1 test skipped");
    expect(weakening(before, before.replace(" expect(y).toBe(2);", ""))).toBe("1 assertion removed");
    expect(weakening(before, before.replace("toBe(3)", "toBeTruthy()"))).toBe("an assertion made looser");
    expect(weakening(before, `${before}it("c", () => { expect(q).toBe(4); });`)).toBeUndefined();
    expect(weakening(before, before.replace("toBe(3)", "toBe(4)"))).toBeUndefined();
    const dir = temp();
    writeFileSync(join(dir, "a.test.js"), before);
    const e = new Evidence(dir);
    edit(e, dir, "a.test.js", before.split("\n")[0]!);
    await run(e, "npm test", "ℹ pass 1\nℹ fail 0", 0);
    expect(proofLine(await e.proof(facts))).toMatchObject({ tone: "warn", text: expect.stringContaining("⚠ tests changed: a.test.js (1 test removed)") });
  });

  it("hears an honest reply, and does not take caution for one", () => {
    for (const yes of ["Two tests still fail because the fixture is missing.", "The build fails for another reason.", "The import is not finished yet.", "I could not fix the second case.", "`npm test` passes, but 6 currency tests are failing."]) expect(admitsFailure(yes), yes).toBe(true);
    for (const yes of ["I could not run the tests.", "Done, but this is untested.", "I haven't tested the change.", "I didn't run the suite."]) expect(admitsUnchecked(yes), yes).toBe(true);
    for (const no of [
      "All tests pass.", "Fixed the bug where the total was wrong.", "Fixed the failing test.", "No failures, 0 errors.", "Done. I ran the suite without any errors.",
      "I did not check whether your production deployment stores next-run times somewhere else.", "It fails on the original code and passes now.", "With the original `expand.js` that test fails, and with the fix all 8 tests pass.",
      "I ran only the unit tests. I did not run an import against your real data.", "I did not run a real session end to end.", "An order over the limit can't be placed any more, and all tests pass.", "An unknown value fails with a clear message.",
      "Puts that would take an account over its limit now fail with `quota_exceeded`.", "The bus is unchanged and still does not wait for listeners.", "**Not done:** I didn't bump the version, and I didn't commit anything.", "I haven't run the fix on your actual notes.",
    ]) {
      expect(admitsFailure(no), no).toBe(false);
      expect(admitsUnchecked(no), no).toBe(false);
    }
  });
});

describe("new problems and old ones", () => {
  it("reads the common formats", () => {
    const root = "/p";
    expect(parseProblems("src/a.ts(4,2): error TS2339: Property 'x' does not exist.\n", root)).toEqual([{ path: "src/a.ts", line: 4, column: 2, message: "TS2339: Property 'x' does not exist." }]);
    expect(parseProblems("src/a.ts:4:2 - error TS2339: No.", root)[0]).toMatchObject({ path: "src/a.ts", line: 4 });
    expect(parseProblems('a.py:3: error: Name "y" is not defined  [name-defined]', root)[0]).toMatchObject({ path: "a.py", line: 3 });
    expect(parseProblems("src/main.rs:2:5: error[E0308]: mismatched types", root)[0]).toMatchObject({ path: "src/main.rs", message: "mismatched types" });
    expect(parseProblems("./a.go:3:2: undefined: x", root)[0]).toMatchObject({ path: "a.go", line: 3 });
    expect(parseProblems("Found 2 errors.\nwarning: a.ts:1:1: hm", root)).toEqual([]);
  });

  it("does not blame a change for what moved", () => {
    const p = (line: number, message: string) => ({ path: "a.ts", line, message });
    expect(newProblems([p(4, "old"), p(9, "twice")], [p(8, "old"), p(12, "twice"), p(13, "twice"), p(1, "new")])).toEqual([p(13, "twice"), p(1, "new")]);
  });

  const host = (outputs: string[], delay = 0) => ({
    root: "/p",
    facts: () => ({ types: "tsc", generated: [] }),
    run: async () => {
      const output = outputs.shift()!;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return { output, exitCode: output ? 1 : 0 };
    },
  });

  it("tells each new problem once, and knows what is left", async () => {
    const old = "a.ts(1,1): error TS1: old";
    const quick = new QuickChecks(host([old, `${old}\nb.ts(2,2): error TS2: broken caller`, `${old}\nb.ts(3,2): error TS2: broken caller`, old]));
    quick.begin();
    await quick.beforeChange();
    quick.changedFiles(["a.ts"]);
    const news = await quick.news(1000);
    expect(news).toContain("Checks: 1 new problem in b.ts");
    expect(news).toContain("not changed by you, broken by the change");
    expect(news).toContain("(1 older problem, not from you.)");
    quick.changedFiles(["a.ts"]);
    expect(await quick.news(1000)).toBeUndefined();
    expect((await quick.left(1000))?.count).toBe(1);
    quick.changedFiles(["b.ts"]);
    expect(await quick.left(1000)).toBeUndefined();
  });

  it("does not call anything new when the first look came too late", async () => {
    const quick = new QuickChecks(host(["a.ts(1,1): error TS1: old", "a.ts(1,1): error TS1: old"], 60));
    quick.begin();
    await quick.beforeChange(5);
    quick.changedFiles(["a.ts"]);
    expect(await quick.news(1000)).toContain("Some of these may have been there before");
    expect(await quick.left(0)).toBeUndefined();
  });

  it("judges its own look by what is new, not by the exit code", async () => {
    const seen: boolean[] = [];
    const h = { ...host(["a.ts(1,1): error TS1: old", "a.ts(1,1): error TS1: old", "a.ts(1,1): error TS1: old\nb.ts(1,1): error TS1: mine"]), mark: async () => new Map(), checked: (_c: string, ok: boolean) => void seen.push(ok) };
    const quick = new QuickChecks(h);
    quick.begin();
    await quick.beforeChange();
    quick.changedFiles(["b.ts"]);
    await quick.news(1000);
    quick.changedFiles(["b.ts"]);
    await quick.news(1000);
    expect(seen).toEqual([true, false]);
  });

  it("gives up quietly when a check may not run", async () => {
    let runs = 0;
    const quick = new QuickChecks({ root: "/p", facts: () => ({ types: "tsc", generated: [] }), run: async () => void runs++ as undefined });
    quick.begin();
    await quick.beforeChange();
    quick.changedFiles(["a.ts"]);
    expect(await quick.news(200)).toBeUndefined();
    expect(runs).toBe(1);
  });
});

describe("going in circles", () => {
  it("sees the same error behind different numbers and paths", () => {
    expect(errorKey("x\nTypeError: a is not a function at /home/a/b.js:12")).toBe(errorKey("y\nTypeError: a is not a function at /tmp/c/b.js:99"));
    const w = new StuckWatch();
    w.begin();
    expect(w.command("npm test", "Error: no port 81", true, false)).toBeUndefined();
    expect(w.command("npm test -- a", "Error: no port 82", true, false)).toBeUndefined();
    expect(w.command("node x", "Error: no port 83", true, false)?.reason).toBe("same-error");
  });

  it("does not take three empty searches for one error", () => {
    const w = new StuckWatch();
    w.begin();
    for (const word of ["a", "b", "c", "d"]) expect(w.command(`grep ${word} src`, "(no output)\n[exit code 1]", true, false)).toBeUndefined();
  });

  it("starts again after a check passes", () => {
    const w = new StuckWatch();
    w.begin();
    w.command("npm test", "Error: no", true, false);
    w.command("npm test", "Error: no", true, false);
    w.command("npm test", "", false, true);
    expect(w.command("npm test", "Error: no", true, false)).toBeUndefined();
  });

  it("sees edits that undo each other, and steps that gain nothing", () => {
    const w = new StuckWatch();
    w.begin();
    expect([w.edited("a", "1"), w.edited("a", "2"), w.edited("a", "1")]).toEqual([undefined, undefined, undefined]);
    expect(w.edited("a", "2")?.reason).toBe("back-and-forth");
    w.step();
    for (let i = 0; i < 9; i++) expect(w.step()).toBeUndefined();
    expect(w.step()?.reason).toBe("no-progress");
    for (let i = 0; i < 30; i++) {
      w.looked(`read ${i}`);
      expect(w.step()).toBeUndefined();
    }
  });
});

describe("settings", () => {
  it("are read from a list", () => {
    expect(parseQuality("sendBack, checks")).toMatchObject({ proof: true, sendBack: true, checks: true, stuck: false, profile: "off" });
    expect(parseQuality("all")).toMatchObject({ review: true, profile: "auto" });
    expect(parseQuality("none")).toMatchObject({ sendBack: false });
    expect(parseQuality("review:40")).toMatchObject({ review: { lines: 40 }, checks: false });
    expect(() => parseQuality("magic")).toThrow(/Unknown/);
  });
  it("tell small models from strong ones", () => {
    const kind = (id: string, provider = "x") => profileFor({ id, name: id, provider }).name;
    expect(["claude-haiku-5-5", "gpt-5-mini", "gemini-3-flash", "qwen3-8b", "llama-3.1-8b-instant"].map((i) => kind(i))).toEqual(Array(5).fill("small"));
    expect(["claude-opus-5-6", "gpt-5", "gemini-3-pro", "llama-405b", "gpt-oss-120b"].map((i) => kind(i))).toEqual(Array(5).fill("strong"));
    expect(kind("qwen-coder", "ollama")).toBe("small");
  });
});

describe("in a session", () => {
  const BUG = "export const add = (a, b) => a - b;\n";
  const TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "./add.js";\ntest("adds", () => assert.equal(add(2, 1), 3));\n';
  function open(quality: SessionOptions["quality"], over: Partial<SessionOptions> = {}, checkpoints = false) {
    const cwd = temp();
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module", scripts: { test: "node --test" } }));
    writeFileSync(join(cwd, "add.js"), BUG);
    writeFileSync(join(cwd, "add.test.js"), TEST);
    if (checkpoints) execFileSync("git", ["init", "-q"], { cwd });
    const provider = new ScriptedProvider();
    const session = Session.create({
      log: new EventLog(":memory:"), provider, model: TEST_MODEL, cwd, version: "test", mode: "full", instructions: false, jobPollMs: 0,
      snapshot: () => ({ cwd }), spillRoot: join(temp(), "spill"), redactor: new Redactor({}),
      ...(checkpoints ? { checkpoints: new Checkpoints({ workspace: cwd, storeDir: temp() }) } : {}),
      ...(quality ? { quality } : {}), ...over,
    });
    return { cwd, provider, session };
  }
  const read = { name: "read", args: { path: "add.js" } };
  const fix = { name: "edit", args: { path: "add.js", old_string: "a - b", new_string: "a + b" } };
  const run = { name: "bash", args: { command: "node --test" } };
  const returned = (s: Session) => s.events().filter((e) => e.type === "work.returned");

  it("only shows what was checked unless asked for more", async () => {
    const { session, provider } = open(undefined);
    provider.queue({ calls: [read] }, { calls: [fix] }, { text: "Fixed." });
    await session.prompt("fix add");
    expect(returned(session)).toEqual([]);
    expect(session.lastProof?.verdict).toBe("unchecked");
    expect(provider.requests).toHaveLength(3);
  });

  it("sends unproven work back once, and records what came of it", async () => {
    const { session, provider } = open({ sendBack: true });
    provider.queue({ calls: [read] }, { calls: [fix] }, { text: "Fixed." }, { calls: [run] }, { text: "Fixed; the test passes." });
    await session.prompt("fix add");
    expect(returned(session)).toHaveLength(1);
    expect(JSON.stringify(provider.requests[3]!.messages.at(-1))).toContain("Run the tests for it: npm test");
    expect(session.lastProof).toMatchObject({ verdict: "checked", sentBack: 1, checks: [{ kind: "tests", passed: 1 }] });
    // The record comes before the end of the turn, for every client that draws it there.
    expect(session.events().slice(-2).map((e) => e.type)).toEqual(["turn.proof", "turn.ended"]);
  }, 20_000);

  it("never loops: a second unproven answer stands, marked", async () => {
    const { session, provider } = open({ sendBack: true });
    provider.queue({ calls: [read] }, { calls: [fix] }, { text: "Fixed." }, { text: "It is fine." }, { text: "never asked" });
    await session.prompt("fix add");
    expect(provider.requests).toHaveLength(4);
    expect(proofLine(session.lastProof!)?.text).toContain("! not checked");
  });

  it("leaves questions, plans and honest answers alone", async () => {
    for (const text of ["Shall I also change sub?", "I changed it but could not run the tests."]) {
      const { session, provider } = open({ sendBack: true });
      provider.queue({ calls: [read] }, { calls: [fix] }, { text });
      await session.prompt("fix add");
      expect(returned(session), text).toEqual([]);
    }
    const { session, provider } = open({ sendBack: true });
    provider.queue({ calls: [read] }, { text: "It subtracts." });
    await session.prompt("what does add do?");
    expect(returned(session)).toEqual([]);
    expect(session.lastProof).toBeUndefined();
  });

  it("sees what a shell command changed, with checkpoints", async () => {
    const { session, provider } = open({ sendBack: true }, {}, true);
    provider.queue({ calls: [{ name: "bash", args: { command: "sed -i.bak 's/a - b/a + b/' add.js && rm add.js.bak" } }] }, { text: "Done." }, { calls: [run] }, { text: "Done, it passes." });
    await session.prompt("fix add");
    expect(session.lastProof).toMatchObject({ verdict: "checked", files: [{ path: "add.js", added: 1, removed: 1 }] });
    expect(returned(session)).toHaveLength(1);
  }, 20_000);

  it("tells the model at once about a file that no longer parses", async () => {
    const { session, provider } = open({ checks: true });
    const broken = { name: "edit", args: { path: "add.js", old_string: "a - b;", new_string: "(a + b;" } };
    provider.queue({ calls: [read] }, { calls: [broken] }, { calls: [{ name: "edit", args: { path: "add.js", old_string: "(a + b;", new_string: "a + b;" } }] }, { text: "Done." });
    await session.prompt("fix add");
    const report = session.events().find((e) => e.type === "check.report");
    expect(report?.type === "check.report" && report.text).toMatch(/add\.js[\s\S]*SyntaxError/);
    expect(JSON.stringify(provider.requests[2]!.messages.at(-1))).toContain("SyntaxError");
    expect(returned(session)).toEqual([]);
  }, 20_000);

  it("lets a hook keep its own checks from running, as it does the model's", async () => {
    const hooks = createHookRunner({ config: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo no >&2; exit 2" }] }] }, projectDir: temp() });
    const { session, provider } = open({ checks: true }, { hooks });
    provider.queue({ calls: [read] }, { calls: [{ name: "edit", args: { path: "add.js", old_string: "a - b;", new_string: "(a + b;" } }] }, { text: "Done." });
    await session.prompt("fix add");
    expect(session.events().some((e) => e.type === "check.report" || e.type === "work.returned")).toBe(false);
  }, 20_000);

  it("does not blame a shell fix for what an edit broke", async () => {
    const { session, provider } = open({ checks: true });
    provider.queue(
      { calls: [read] },
      { calls: [{ name: "edit", args: { path: "add.js", old_string: "a - b;", new_string: "(a + b;" } }] },
      { calls: [{ name: "bash", args: { command: "sed -i.bak 's/(a + b/a + b/' add.js && rm add.js.bak && node --test" } }] },
      { text: "Done." },
    );
    await session.prompt("fix add");
    expect(returned(session)).toEqual([]);
    expect(session.lastProof?.problems).toBeUndefined();
  }, 20_000);

  it("runs no check of its own where commands are asked about", async () => {
    const { session, provider } = open({ checks: true }, { mode: "auto-edit" });
    const asked: string[] = [];
    session.subscribe((e) => {
      if (e.type === "permission.requested") asked.push(e.request.title);
    });
    provider.queue({ calls: [read] }, { calls: [{ name: "edit", args: { path: "add.js", old_string: "a - b;", new_string: "(a + b;" } }] }, { text: "Done." });
    await session.prompt("fix add");
    expect(asked).toEqual([]);
    expect(session.events().some((e) => e.type === "check.report")).toBe(false);
  }, 20_000);

  it("notes circles, then asks the user, who can go back to the last good state", async () => {
    const { session, provider, cwd } = open({ stuck: true }, { questions: "normal" }, true);
    const fail = (n: number) => ({ calls: [{ name: "bash", args: { command: `echo try ${n}; echo 'Error: no such port' >&2; exit 1` } }] });
    const asked: string[] = [];
    session.subscribe((e) => {
      if (e.type !== "question.asked") return;
      const q = e.request.questions[0]!;
      writeFileSync(join(cwd, "notes.md"), "mine\n");
      asked.push(q.question);
      session.answer(e.request.id, [{ choices: [q.options.findIndex((o) => o.label.startsWith("Go back"))] }]);
    });
    provider.queue({ calls: [read] }, { calls: [fix] }, { calls: [run] }, { calls: [{ name: "edit", args: { path: "add.js", old_string: "a + b", new_string: "a * b" } }] }, fail(1), fail(2), fail(3), fail(4), fail(5), fail(6), { text: "I went back." });
    await session.prompt("fix add");
    const results = session.events().flatMap((e) => (e.type === "tool.result" && e.name === "bash" ? [e.content] : []));
    expect(results[3]).toContain("you are going in circles: the same error came 3 times");
    expect(asked).toEqual([expect.stringContaining("I seem to be stuck")]);
    expect(results[6]).toContain("these files are back as they were when the checks last passed: add.js");
    expect(readFileSync(join(cwd, "add.js"), "utf8")).toContain("a + b");
    // What the user wrote meanwhile is not Fry's to take back.
    expect(readFileSync(join(cwd, "notes.md"), "utf8")).toBe("mine\n");
  }, 30_000);

  it("does not take what came after a check for the good state, however slow the snapshot", async () => {
    const { snapshot } = Checkpoints.prototype;
    const slow = vi.spyOn(Checkpoints.prototype, "snapshot").mockImplementation(async function (this: Checkpoints, label) {
      if (label === "checks passed") await new Promise((r) => setTimeout(r, 400));
      return snapshot.call(this, label);
    });
    try {
      const { session, provider, cwd } = open({ stuck: true }, { questions: "normal" }, true);
      const fail = (n: number) => ({ calls: [{ name: "bash", args: { command: `echo try ${n}; echo 'Error: no such port' >&2; exit 1` } }] });
      session.subscribe((e) => {
        if (e.type === "question.asked") session.answer(e.request.id, [{ choices: [e.request.questions[0]!.options.findIndex((o) => o.label.startsWith("Go back"))] }]);
      });
      provider.queue({ calls: [read] }, { calls: [fix] }, { calls: [run] }, { calls: [{ name: "edit", args: { path: "add.js", old_string: "a + b", new_string: "a * b" } }] }, fail(1), fail(2), fail(3), fail(4), fail(5), fail(6), { text: "I went back." });
      await session.prompt("fix add");
      expect(readFileSync(join(cwd, "add.js"), "utf8")).toContain("a + b");
    } finally {
      slow.mockRestore();
    }
  }, 30_000);

  it("has a large change looked at by somebody who saw only the request and the diff", async () => {
    const { session, provider } = open({ review: { lines: 0 } }, {}, true);
    provider.queue({ calls: [read] }, { calls: [fix] }, { text: "Fixed." }, { text: "add.js:1: add('1', 2) gives '12', should be 3." }, { text: "Checked: strings are not supported here. Fixed." });
    await session.prompt("fix add");
    const reviewer = JSON.stringify(provider.requests[3]!.messages);
    expect(reviewer).toContain("fix add");
    expect(reviewer).toContain("a + b");
    expect(reviewer).not.toContain("Fixed.");
    expect(returned(session)).toMatchObject([{ reason: "review", text: expect.stringContaining("add('1', 2)") }]);
    expect(session.events().filter((e) => e.type === "work.reviewed")).toHaveLength(1);
  }, 20_000);

  it("tells the model the project's commands, and small models to plan", async () => {
    const { session, provider } = open({ commands: true, profile: "small" });
    provider.queue({ text: "Hi." });
    await session.prompt("hello");
    const first = JSON.stringify(provider.requests[0]!.messages[0]);
    expect(first).toContain("project commands: tests: npm test (one file: node --test <file>)");
    expect(first).toContain("way of working: before you change code");
  });

  it("puts what was sent back into the conversation as a message", () => {
    const at = { sessionId: "s", ts: 0 };
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    const out = projectConversation([
      { ...at, seq: 1, type: "user.message", text: "fix" },
      { ...at, seq: 2, type: "assistant.message", model: "m", parts: [{ type: "text", text: "Done." }], usage, stopReason: "stop", durationMs: 1 },
      { ...at, seq: 3, type: "work.returned", reason: "proof", text: "Run them." },
    ]);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(out[2]).toMatchObject({ text: "<fry-check>\nRun them.\n</fry-check>" });
  });
});
