import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { main } from "../src/cli.js";

function start(t, fixture) {
  const dir = mkdtempSync(join(tmpdir(), "jotter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "data.json");
  if (fixture) cpSync(fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)), path);
  const run = (...argv) => {
    const out = [];
    const err = [];
    const code = main(argv, { JOTTER_DATA: path }, (s) => out.push(s), (s) => err.push(s));
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { run, saved: () => JSON.parse(readFileSync(path, "utf8")) };
}

test("add, list and search", (t) => {
  const { run } = start(t);
  assert.equal(run("notebook", "add", "Work").out, 'added notebook "Work"');
  assert.equal(run("add", "Call", "--notebook", "work", "--tag", "phone").code, 0);
  assert.equal(run("list", "--notebook", "Work").out, "Work: Call");
  assert.equal(run("search", "notebook:Work", "tag:phone").out, "Work: Call");
  assert.equal(run("add", "Call", "--notebook", "Garden").err, 'jotter: there is no notebook "Garden"');
});

test("saved searches and the template are kept", (t) => {
  const { run } = start(t, "v1.json");
  run("search", "--save", "calls", "notebook:Work tag:phone");
  run("template", "[{{notebook}}] {{title}}");
  assert.equal(run("saved", "calls").out, "[Work] Call the printer");
});

test("a file of version 1 is upgraded when it is saved", (t) => {
  const { run, saved } = start(t, "v1.json");
  assert.equal(run("notebook", "list").out, "Work (1)\nHome (1)");
  run("notebook", "add", "Garden");
  assert.equal(saved().version, 3);
});

test("a file of version 2 keeps its searches and its template", (t) => {
  const { run, saved } = start(t, "v2.json");
  assert.equal(run("saved", "calls").out, "[Work] The folder: blue");
  run("notebook", "add", "Garden");
  assert.deepEqual(saved().searches, { calls: 'notebook:Work "folder: blue"' });
});

test("the old words still work", (t) => {
  const { run } = start(t, "v2.json");
  const r = run("list", "--folder", "Work");
  assert.equal(r.out, "[Work] The folder: blue");
  assert.match(r.err, /--notebook/);
  assert.match(run("search", "folder:work").err, /notebook:/);
});
