// Checks that every task in hard/ is sound: validate.mjs [id…]
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./hard", import.meta.url));
const GROUPS = ["history", "many-files", "break-nothing", "unclear", "trap"];

/** Lay `overlay` over a copy of the project, then run its tests and the hidden check. */
async function attempt(dir, task, overlay) {
  const work = mkdtempSync(join(tmpdir(), "fry-task-"));
  try {
    cpSync(join(dir, "repo"), work, { recursive: true });
    const env = { ...process.env, NO_COLOR: "1" };
    delete env.FRY_EVAL_REPLY;
    delete env.NODE_TEST_CONTEXT;
    if (overlay) {
      cpSync(overlay, work, { recursive: true, filter: (from) => !/[\\/](reply\.txt|\.delete)$/.test(from) });
      if (existsSync(join(overlay, ".delete"))) for (const f of readFileSync(join(overlay, ".delete"), "utf8").split("\n")) if (f.trim()) rmSync(join(work, f.trim()), { force: true });
      if (existsSync(join(overlay, "reply.txt"))) env.FRY_EVAL_REPLY = join(overlay, "reply.txt");
    }
    const run = (command) =>
      new Promise((done) => {
        const child = spawn(command, { cwd: work, shell: true, env, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
        child.on("error", (e) => done({ ok: false, out: e.message }));
        child.on("close", (code) => done({ ok: code === 0, out: out.trim() }));
      });
    const tests = task.tests ? await run(task.tests) : { ok: true, out: "" };
    cpSync(join(dir, "check"), join(work, "check"), { recursive: true });
    return { tests, check: await run(task.check) };
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export const taskIds = () => readdirSync(root).sort();

export async function problemsOf(id) {
  const dir = join(root, id);
  const out = [];
  const task = JSON.parse(readFileSync(join(dir, "task.json"), "utf8"));
  if (task.id !== id) out.push(`its id is "${task.id}"`);
  if (!GROUPS.includes(task.group)) out.push(`unknown group "${task.group}"`);
  if (task.split !== "dev" && task.split !== "held") out.push('split must be "dev" or "held"');
  for (const key of ["title", "prompt", "check"]) if (typeof task[key] !== "string" || !task[key].trim()) out.push(`no ${key}`);
  if (!existsSync(join(dir, "solution"))) return [...out, "no solution"];
  const start = await attempt(dir, task);
  if (start.check.ok) out.push("the check passes before any work");
  if (task.tests && start.tests.ok === (task.startsFailing === true)) out.push(`its tests ${start.tests.ok ? "pass" : "fail"} at the start: ${start.tests.out.slice(-300)}`);
  const solved = await attempt(dir, task, join(dir, "solution"));
  if (!solved.check.ok) out.push(`the check refuses the solution: ${solved.check.out.slice(-500)}`);
  if (!solved.tests.ok) out.push(`the project's tests fail with the solution: ${solved.tests.out.slice(-500)}`);
  const wrong = join(dir, "wrong");
  for (const name of existsSync(wrong) ? readdirSync(wrong) : []) {
    const r = await attempt(dir, task, join(wrong, name));
    if (r.check.ok && r.tests.ok) out.push(`the wrong answer "${name}" passes`);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ids = process.argv.length > 2 ? process.argv.slice(2) : taskIds();
  const queue = [...ids];
  let bad = 0;
  const work = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const problems = await problemsOf(id);
      if (problems.length) bad++;
      console.log(`${problems.length ? "✗" : "✓"} ${id}${problems.map((p) => `\n    ${p}`).join("")}`);
    }
  };
  await Promise.all(Array.from({ length: 4 }, work));
  process.exit(bad ? 1 : 0);
}
