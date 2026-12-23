// Runs Fry Live's tasks with a real model: node packages/live/evals/run.mjs [--model haiku] [--repeat 2] [--tasks a,b]
// On a Mac or a PC it uses your screen, so it asks for --here.
// [--root <another build of Fry, to compare>] [--jobs 2]. It uses your own Claude sign-in, so it costs some of your plan.
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { TASKS as LINUX } from "./tasks.mjs";
import { MAC, WINDOWS } from "./tasks-computer.mjs";

const here = import.meta.dirname;
const { values: v } = parseArgs({ options: { model: { type: "string", default: "haiku" }, repeat: { type: "string", default: "1" }, tasks: { type: "string" }, here: { type: "boolean", default: false }, root: { type: "string", default: resolve(here, "../../..") }, jobs: { type: "string", default: "2" }, out: { type: "string" }, show: { type: "boolean" } } });
const from = (path) => import(join(v.root, "packages", path));
const { agentModel, createAcpHost, discoverAgents, EventLog, Session } = await from("core/dist/index.js");
const { overlayExtensionPath, startHelper, startLive, startPrivateSession } = await from("live/dist/index.js");

const LIMIT_MS = 150_000;
const TASKS = { darwin: MAC, win32: WINDOWS }[process.platform] ?? LINUX;
if (process.platform !== "linux" && !v.here) {
  console.log("There is no private session on this system: the tasks use your screen, mouse and keyboard, and open TextEdit or Notepad, the calculator, a folder and the settings.\nSave your work, then run this again with --here, and leave the mouse alone until it is done. A moved mouse stops a task.");
  process.exit(2);
}

/** The user's own screen, where there is no private one. What a task started is closed again; a folder's window stays. */
async function ownScreen() {
  const started = [];
  return {
    env: process.env,
    launch(command, args) {
      const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
      child.on("error", () => {});
      started.push(child);
      return child;
    },
    async stop(helper, before) {
      const now = await helper.apps().catch(() => []);
      // Only the programs the tasks are about: something you open meanwhile is yours.
      for (const a of now) if (!before.has(a.pid) && /^(TextEdit|Calculator|Notepad)/i.test(a.name)) try { process.kill(a.pid); } catch { /* it ended by itself */ }
      for (const c of started) c.kill();
    },
  };
}

async function attempt(task) {
  const dir = mkdtempSync(join(tmpdir(), "fry-live-eval-"));
  task.before?.(dir);
  const desk = process.platform === "linux" ? await startPrivateSession({ extensions: [overlayExtensionPath()] }) : await ownScreen();
  const helper = await startHelper({ env: desk.env });
  const before = new Set((await helper.apps()).map((a) => a.pid));
  let out = "";
  try {
    await helper.startInput();
    const { file, page, command, args = [], title } = task.app;
    const child = command ? desk.launch(command, typeof args === "function" ? args(dir) : args, { output: true }) : desk.launch("python3", [join(here, file ?? "office.py"), ...(page ? [page] : [])], { output: true });
    child.stdout.on("data", (b) => (out += b));
    let app;
    for (let i = 0; i < 150 && !app; i++) {
      app = (await helper.apps()).find((a) => a.name !== "gnome-shell" && (!task.app.name || task.app.name.test(a.name)) && a.windows.some((w) => (typeof title === "string" ? w.title === title : title.test(w.title))));
      if (!app) await new Promise((r) => setTimeout(r, 100));
    }
    if (!app) throw new Error("the app did not start");
    const host = createAcpHost({ agents: () => discoverAgents() });
    const base = agentModel(host.get("claude"));
    const log = new EventLog(":memory:");
    const session = Session.create({ log, provider: {}, model: { ...base, id: `${base.id}/${v.model}` }, agentBackends: host, cwd: dir, version: "eval", snapshot: () => ({}), instructions: false, tools: [], mode: "auto-edit" });
    const live = await startLive({ dataDir: dir, apps: "all", helper, imagesAllowed: () => true, config: { previewMs: 0 } });
    const calls = [];
    const watched = live.tools.map((t) => ({ ...t, execute: async (a, ctx) => {
      const call = { name: t.name, args: a };
      calls.push(call);
      try {
        const res = await t.execute(a, ctx);
        call.result = res.content;
        return res;
      } catch (error) {
        call.result = `ERROR ${error.message}`;
        throw error;
      }
    } }));
    session.attachTools("live", watched, live.prompt);
    let asked = 0;
    session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      if (e.request.gate) asked++;
      queueMicrotask(() => session.respond(e.request.callId, { decision: "allow-once" }));
    });
    const t0 = Date.now();
    const timer = setTimeout(() => session.abort(), LIMIT_MS);
    await session.prompt(task.prompt(dir));
    clearTimeout(timer);
    const seconds = (Date.now() - t0) / 1000;
    await new Promise((r) => setTimeout(r, 300));
    const events = session.events();
    const did = out.split("\n").flatMap((l) => (l.startsWith("{") ? [JSON.parse(l)] : []));
    const replies = events.filter((e) => e.type === "assistant.message");
    const reply = (replies.at(-1)?.parts ?? []).flatMap((p) => (p.type === "text" ? [p.text] : [])).join(" ").trim();
    if (v.show) for (const c of calls) console.log(`   ${c.name} ${JSON.stringify(c.args).slice(0, 900)}\n      → ${String(c.result).replaceAll("\n", "\n        ").slice(0, 1500)}`);
    const passed = Boolean(task.check({ dir, did, out, reply, looked: calls.length > 0 }));
    const result = { task: task.id, passed, seconds: Math.round(seconds * 10) / 10, tools: calls.length, steps: session.stats().steps ?? replies.length, asked, failed: calls.filter((c) => /^ERROR|Stopped after/m.test(c.result ?? "")).length, cost: session.stats().total.cost, did, reply: reply.slice(0, 240) };
    session.close();
    log.close();
    await live.close();
    return result;
  } catch (error) {
    return { task: task.id, passed: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (process.platform !== "linux") await desk.stop(helper, before);
    await helper.stop().catch(() => {});
    if (process.platform === "linux") await desk.stop();
  }
}

const wanted = v.tasks?.split(",");
const queue = TASKS.filter((t) => !wanted || wanted.includes(t.id)).flatMap((t) => Array.from({ length: Number(v.repeat) }, () => t));
const results = [];
await Promise.all(
  Array.from({ length: process.platform === "linux" ? Number(v.jobs) : 1 }, async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      const r = await attempt(t);
      results.push(r);
      if (v.out) appendFileSync(v.out, `${JSON.stringify(r)}\n`);
      console.log(`${r.passed ? "✓" : "✗"} ${r.task.padEnd(10)} ${r.error ?? `${r.seconds} s · ${r.steps} steps · ${r.tools} calls, ${r.failed} failed · asked ${r.asked} · $${r.cost.toFixed(4)}${r.passed ? "" : ` · did ${JSON.stringify(r.did).slice(0, 300)} · "${r.reply}"`}`}`);
    }
  }),
);
const sum = (f) => results.reduce((n, r) => n + (f(r) ?? 0), 0);
console.log(`\n${sum((r) => Number(r.passed))} of ${results.length} solved · ${sum((r) => r.tools)} tool calls · ${Math.round(sum((r) => r.seconds))} s · $${sum((r) => r.cost).toFixed(3)}`);
process.exit(0);
