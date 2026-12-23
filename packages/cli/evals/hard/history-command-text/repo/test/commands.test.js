import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { splitWords } from "../src/expand.js";
import { loadCommands } from "../src/load.js";
import { helpLines, promptFor } from "../src/prompt.js";

const { commands, warnings } = loadCommands(fileURLToPath(new URL("../commands", import.meta.url)));
const sent = (line) => promptFor(line, commands).text;

test("commands are found, folders become prefixes", () => {
  assert.deepEqual(commands.map((c) => c.name), ["explain", "git:commit", "git:pr", "greet", "tidy"]);
  assert.deepEqual(warnings, []);
  assert.equal(helpLines(commands).at(-1), `${"/tidy".padEnd(36)}Tidy up`);
});

test("words are filled in", () => {
  assert.equal(sent('/greet "Ada Lovelace" hi'), 'Write a short greeting for Ada Lovelace and say "hi".');
  assert.equal(sent("/greet Ada"), 'Write a short greeting for Ada and say "".');
});

test("everything typed is filled in", () => {
  assert.match(sent("/explain  main.js and what it starts "), /project: main\.js and what it starts\n\nStart with "main\.js"/);
});

test("a template without placeholders gets it at the end", () => {
  assert.match(sent("/tidy only in src"), /Change nothing else\.\n\nArguments: only in src$/);
  assert.match(sent("/tidy"), /Change nothing else\.$/);
});

test("commands in a template become a note", () => {
  assert.match(sent("/git:commit the new menu"), /Staged: \(Run `git diff --cached --stat` with bash to get this information\.\)/);
  assert.match(sent("/git:pr 12 tests"), /description: \(Run `gh pr view 12` with bash/);
});

test("other lines go out as they are", () => {
  assert.equal(sent("what costs $1?"), "what costs $1?");
  assert.equal(sent("//etc/hosts is empty"), "/etc/hosts is empty");
  assert.match(promptFor("/pr 1", commands).error, /Did you mean \/git:pr\?/);
});

test("words are split like a shell does", () => {
  assert.deepEqual(splitWords(`a "b c" 'd "e' f\\ g "h\\"i"`), ["a", "b c", 'd "e', "f g", 'h"i']);
});
