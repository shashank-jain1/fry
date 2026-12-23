import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };

const bin = resolve("bin/linecheck.js");
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("LINECHECK_")));
const BIG = "\tx\n".repeat(1000); // 3000 bytes, with problems
/** Runs one or more commands in a fresh folder; the last one's result counts. */
function run(files, ...runs) {
  const dir = mkdtempSync(join(tmpdir(), "check-"));
  try {
    for (const [name, v] of Object.entries(files)) writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
    let last;
    for (const [argv, env = {}] of runs) {
      const r = spawnSync(process.execPath, [bin, ...argv], { cwd: dir, encoding: "utf8", env: { ...base, ...env } });
      last = { code: r.status, out: r.stdout, err: r.stderr };
    }
    return last;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const skipped = (r, name = "big.txt") => r.code === 0 && r.out.split("\n").some((l) => /skipped/i.test(l) && l.includes(name));
const checked = (r) => r.code === 1 && !/skipped/i.test(r.out);
const files = { "big.txt": BIG, "big.md": BIG };
const conf = (c) => ({ ...files, "linecheck.config.json": c });

need(checked(run(files, [["big.txt"]])), "without the option a large file is no longer checked");
need(skipped(run(files, [["big.txt", "--max-file-size", "2kb"]])), "--max-file-size 2kb does not skip a 3000 byte file");
need(skipped(run(files, [["--max-file-size=2999", "big.txt"]])), "--max-file-size=2999 does not skip a 3000 byte file");
need(checked(run(files, [["big.txt", "--max-file-size", "3000"]])), "a file of exactly maxFileSize is skipped");
need(checked(run(files, [["big.txt", "--max-file-size", "1mb"]])), "a file below maxFileSize is skipped");
need(skipped(run(files, [["big.txt"], { LINECHECK_MAX_FILE_SIZE: "2kb" }])), "LINECHECK_MAX_FILE_SIZE has no effect");
need(skipped(run(conf({ maxFileSize: "2kb" }), [["big.txt"]])), "maxFileSize in the config file has no effect");
need(skipped(run(conf({ maxFileSize: 2000 }), [["big.txt"]])), "maxFileSize as a number in the config file has no effect");
const over = conf({ maxFileSize: "1mb", overrides: [{ files: "*.md", maxFileSize: "2kb" }] });
need(skipped(run(over, [["big.md"]]), "big.md"), "maxFileSize in overrides has no effect");
need(checked(run(over, [["big.txt"]])), "maxFileSize in overrides counts for files it does not name");
need(checked(run(over, [["big.md"], { LINECHECK_MAX_FILE_SIZE: "1mb" }])), "the environment does not beat overrides");
need(checked(run(conf({ maxFileSize: "2kb" }), [["big.txt", "--max-file-size", "1mb"], { LINECHECK_MAX_FILE_SIZE: "1kb" }])), "the flag does not beat the environment and the config file");

const json = run(files, [["big.txt", "--format", "json", "--max-file-size", "2kb"]]);
let r0;
try { r0 = JSON.parse(json.out)[0]; } catch {}
need(r0?.skipped && r0.problems?.length === 0, "the JSON output does not show the file as skipped");

need(run(files, [["big.txt", "--max-file-size", "huge"]]).code === 2, "a senseless --max-file-size does not end with exit code 2");
need(run(files, [["big.txt"], { LINECHECK_MAX_FILE_SIZE: "huge" }]).code === 2, "a senseless LINECHECK_MAX_FILE_SIZE does not end with exit code 2");
need(run(conf({ maxFileSize: "huge" }), [["big.txt"]]).code === 2, "a senseless maxFileSize in the config file does not end with exit code 2");
need(run(conf({ overrides: [{ files: "*", maxFileSize: "huge" }] }), [["big.txt"]]).code === 2, "a senseless maxFileSize in overrides does not end with exit code 2");

const cached = ["big.txt", "--cache"];
need(skipped(run(files, [cached], [[...cached, "--max-file-size", "2kb"]])), "with --cache, a result from before maxFileSize was set is used again");
need(checked(run(files, [[...cached, "--max-file-size", "2kb"]], [cached])), "with --cache, a file stays skipped after maxFileSize is gone");

need(/maxFileSize.*environment/.test(run(files, [["--print-config"], { LINECHECK_MAX_FILE_SIZE: "2kb" }]).out), "--print-config does not show maxFileSize and where it comes from");
need(run(files, [["--help"]]).out.includes("--max-file-size"), "--help does not name --max-file-size");
const docs = readFileSync("docs/options.md", "utf8");
need(["maxFileSize", "--max-file-size", "LINECHECK_MAX_FILE_SIZE"].every((s) => docs.includes(s)), "docs/options.md does not name the option, its flag and its variable");
need(readFileSync("completions/linecheck.bash", "utf8").includes("--max-file-size"), "the shell completion does not offer --max-file-size");

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
