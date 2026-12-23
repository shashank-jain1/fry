import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { heyCommand } from "../src/cli.js";
import { Learned } from "../src/learn.js";

let dir;
let file;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "learn-"));
  file = join(dir, "data", "learned.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("notes are kept for the next start", () => {
  const fry = new Learned(file);
  assert.equal(fry.note("my sister is called Meera"), true);
  assert.equal(fry.note("the door code is 482913"), false);
  assert.match(new Learned(file).about(), /my sister is called Meera/);
});

test("the same words leading to the same thing twice need no model", () => {
  const fry = new Learned(file);
  for (const times of [1, 2]) {
    fry.heard("fire up the browser");
    assert.equal(fry.know("fire up the browser").does, undefined, `time ${times}`);
    fry.did("fire up the browser", { do: "open", what: "firefox" });
  }
  assert.deepEqual(fry.know("Fire up the browser!").does, { do: "open", what: "firefox" });
  assert.deepEqual(fry.favourites, ["firefox"]);
});

test("a correction teaches what was misheard", () => {
  const fry = new Learned(file);
  fry.heard("open slag");
  assert.equal(fry.heard("no, I said open slack"), "open slack");
  assert.equal(fry.know("open slag").means, "open slack");
});

test("ways of saying things can be taught", () => {
  const fry = new Learned(file);
  fry.teach("Movie time", "open Netflix");
  assert.equal(fry.know("movie time").means, "open Netflix");
});

test("lines can be listed and forgotten", () => {
  const fry = new Learned(file);
  fry.note("tea, not coffee");
  fry.teach("movie time", "open Netflix");
  assert.equal(heyCommand(["learned"], file), '  1  You told it: tea, not coffee\n  2  "movie time" → open Netflix');
  assert.equal(heyCommand(["forget", "1"], file), "Forgotten.");
  assert.equal(heyCommand(["forget", "2"], file), "There is no line 2; see fry hey learned.");
  assert.equal(heyCommand(["learned"], file), '  1  "movie time" → open Netflix');
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).notes, []);
});
