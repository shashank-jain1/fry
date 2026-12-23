import { readFileSync } from "node:fs";
import { ConfigError, parseConfig } from "../src/config.js";
import { createRunner } from "../src/runner.js";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const part = async (name, work) => {
  try { await work(); } catch (error) { problems.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`); }
};

const parse = (value) => parseConfig(JSON.stringify({ folder: "x", ...value }));
/** Runs the hooks for "start" with a stand-in for exec, that answers `result`. */
async function go(value, result = { code: 0, timedOut: false }) {
  const calls = [];
  const lines = [];
  const runner = createRunner(parse(value), { log: (...s) => lines.push(s.join(" ")), exec: async (command, options) => { calls.push({ command, ms: options?.timeoutMs }); return result; } });
  return { finished: await runner.run("start"), calls, ms: calls.map((c) => c.ms), lines };
}
const hook = (more) => ({ on: "start", run: "a", ...more });
const none = (ms) => ms === undefined || ms === null || ms === Infinity;

await part("the unit", async () => {
  const [ms] = (await go({ hooks: [hook({ timeout: 90 })] })).ms;
  need(ms === 90_000, `"timeout": 90 ends a hook after ${ms} ms, but lengths of time in the config are in seconds`);
  need((await go({ hooks: [hook({ timeout: 0.5 })] })).ms[0] === 500, `"timeout": 0.5 does not mean half a second`);
});
await part("no timeout", async () => {
  need(none((await go({ hooks: [hook()] })).ms[0]), "a hook without a timeout has one now");
  need(none((await go({ hooks: [hook({ timeout: 0 })] })).ms[0]), `"timeout": 0 does not turn the limit off`);
});
await part("hookDefaults", async () => {
  const { ms } = await go({ hookDefaults: { timeout: 3 }, hooks: [hook(), hook({ timeout: 5 }), hook({ timeout: 0 })] });
  need(ms[0] === 3000, "timeout in hookDefaults has no effect");
  need(ms[1] === 5000, "the timeout of a hook does not beat hookDefaults");
  need(none(ms[2]), `"timeout": 0 of a hook does not turn off the one in hookDefaults`);
});
await part("a hook that times out", async () => {
  const over = { code: null, timedOut: true };
  const r = await go({ hooks: [hook({ timeout: 2, retries: 2, onFailure: "stop" }), hook({ run: "b" })] }, over);
  need(r.finished === false && r.calls.map((c) => c.command).join() === "a,a,a", "a hook that times out is not treated as failed (retries, then onFailure)");
  need(r.ms.join() === "2000,2000,2000", "not each try gets the full timeout");
  need(r.lines.some((l) => /time[ds]?[\s-]*out/i.test(l)), "the log does not say that the hook timed out");
  const other = await go({ hooks: [hook({ timeout: 2 })] }, { code: 3, timedOut: false });
  need(other.lines.some((l) => /\b3\b/.test(l)) && !other.lines.some((l) => /timed[\s-]*out/i.test(l)), "the log says that a hook timed out which failed for another reason");
});
for (const bad of [-1, "30", null, "2s"]) for (const [where, value] of [["hooks[0].timeout", { hooks: [hook({ timeout: bad })] }], ["hookDefaults.timeout", { hookDefaults: { timeout: bad }, hooks: [] }]]) {
  let error;
  try { parse(value); } catch (e) { error = e; }
  need(error instanceof ConfigError && error.message.includes(where), `${where} = ${JSON.stringify(bad)} is not refused with its place`);
}
need(/`timeout`|"timeout"/.test(readFileSync("docs/config.md", "utf8")), "docs/config.md does not explain timeout");

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
