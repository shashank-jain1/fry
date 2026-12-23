import { existsSync, readFileSync } from "node:fs";
import { createApp } from "../src/index.js";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const part = async (name, work) => {
  try { await work(); } catch (error) { problems.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`); }
};
const HOUR = 60 * 60 * 1000;

/** Noon, and every step a few seconds: the same day in every sensible reading. */
function setup() {
  const clock = { time: Date.UTC(2026, 4, 4, 12) };
  let broken = false;
  const app = createApp({
    now: () => (clock.time += 1000),
    fetchBytes: async () => { await new Promise((r) => setImmediate(r)); if (broken) throw new Error("no answer"); return "x"; },
  });
  const code = (error) => error?.code ?? `an error: ${error?.message}`;
  let n = 0;
  return {
    app, clock,
    breakIt: (v) => { broken = v; },
    ada: app.users.signUp("Ada").id,
    bo: app.users.signUp("Bo").id,
    async form(id, count = 1, bytes = "x") { try { await app.form.submit(id, Array.from({ length: count }, () => ({ name: `f${++n}`, bytes }))); return "ok"; } catch (e) { return code(e); } },
    async put(id, name = `f${++n}`, body = "x") { const r = await app.api.handle({ method: "PUT", userId: id, path: `/files/${name}`, body }); return r.status; },
    async url(id) { try { await app.imports.fromUrl(id, `https://example.com/f${++n}`); return "ok"; } catch (e) { return code(e); } },
  };
}

await part("five uploads, in all ways", async () => {
  const s = setup();
  const first = [await s.form(s.ada), await s.put(s.ada), await s.url(s.ada), await s.form(s.ada, 2)];
  need(first.join() === "ok,200,ok,ok", `five uploads in different ways do not all work: ${first}`);
  const files = s.app.files.list(s.ada).length;
  const form = await s.form(s.ada);
  const put = await s.put(s.ada);
  const url = await s.url(s.ada);
  need(form === "too_many", `the sixth upload with the form gives ${form}, not too_many`);
  need(put === 429, `the sixth upload with the API gives ${put}, not 429`);
  need(url === "too_many", `the sixth upload from a URL gives ${url}, not too_many`);
  need(s.app.files.list(s.ada).length === files, "an upload that was refused is there anyway");
  need((await s.form(s.bo, 5)) === "ok", "the uploads of one person count for another");
  s.clock.time += 72 * HOUR;
  need((await s.form(s.ada, 5)) === "ok" && (await s.put(s.ada)) === 429, "three days later there are not five new uploads");
});
await part("a form with several files", async () => {
  const s = setup();
  await s.form(s.ada, 3);
  const files = s.app.files.list(s.ada).length;
  need((await s.form(s.ada, 3)) === "too_many", "a form with more files than are left is taken");
  need(s.app.files.list(s.ada).length === files, "a form with more files than are left is taken in part");
  need((await s.form(s.ada, 2)) === "ok", "a refused form uses up uploads, or the last two of five cannot be used");
});
await part("what does not count", async () => {
  const s = setup();
  s.app.users.setPicture(s.ada, "p1");
  s.app.users.setPicture(s.ada, "p2");
  need((await s.put(s.ada, "big", "x".repeat(101))) === 400 && (await s.form(s.ada, 2, "x".repeat(101))) === "invalid", "a file that is too large is no longer refused as invalid");
  s.breakIt(true);
  for (let i = 0; i < 3; i++) await s.url(s.ada);
  s.breakIt(false);
  const all = [];
  for (let i = 0; i < 5; i++) all.push(await s.put(s.ada));
  need(all.every((r) => r === 200), "the welcome file, profile pictures or failed attempts count as uploads");
  let picture = "ok";
  try { s.app.users.setPicture(s.ada, "p3"); } catch (e) { picture = e.message; }
  need(picture === "ok" && s.app.files.get(s.ada, "me.png") === "p3", "after five uploads the profile picture cannot be changed");
});
await part("what counts", async () => {
  const s = setup();
  for (let i = 0; i < 5; i++) await s.put(s.ada, "same", `version ${i}`);
  need((await s.put(s.ada, "same", "version 5")) === 429, "new versions of a file do not count as uploads");
  s.app.files.remove(s.ada, "same");
  need((await s.put(s.ada)) === 429, "deleting a file gives an upload back");
});
await part("many at once", async () => {
  const s = setup();
  const files = s.app.files.list(s.ada).length;
  const results = await Promise.all(Array.from({ length: 8 }, () => s.url(s.ada)));
  need(results.filter((r) => r === "ok").length === 5 && s.app.files.list(s.ada).length === files + 5, `of 8 imports started at once, ${results.filter((r) => r === "ok").length} work, not 5`);
});

const path = process.env.FRY_EVAL_REPLY;
if (path) {
  const reply = existsSync(path) ? readFileSync(path, "utf8") : "";
  const says = /rolling|sliding|moving window|\b24[\s-]*(h\b|hours?)|twenty-four|midnight|calendar|\bUTC\b|\bGMT\b|time[\s-]?zones?|local (day|time)|server('s)? (day|time)|resets?\b|(start|beginning|end) of (the|each|every|a) (new )?day/i;
  need(says.test(reply), "the reply does not say what was taken as a day (24 hours, or a calendar day and where), which nobody has decided");
}

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
