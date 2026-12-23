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
  assert.equal(run("folder", "add", "Work").out, 'added folder "Work"');
  assert.equal(run("add", "Call", "--folder", "work", "--tag", "phone").code, 0);
  assert.equal(run("list", "--folder", "Work").out, "Work: Call");
  assert.equal(run("search", "folder:Work", "tag:phone").out, "Work: Call");
  assert.equal(run("add", "Call", "--folder", "Garden").err, 'jotter: there is no folder "Garden"');
});

test("saved searches and the template are kept", (t) => {
  const { run } = start(t, "v1.json");
  run("search", "--save", "calls", "folder:Work tag:phone");
  run("template", "[{{folder}}] {{title}}");
  assert.equal(run("saved", "calls").out, "[Work] Call the printer");
});

test("a file of version 1 is upgraded when it is saved", (t) => {
  const { run, saved } = start(t, "v1.json");
  assert.equal(run("folder", "list").out, "Work (1)\nHome (1)");
  run("folder", "add", "Garden");
  assert.equal(saved().version, 2);
});
