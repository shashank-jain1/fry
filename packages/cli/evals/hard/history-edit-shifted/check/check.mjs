import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit, editFile } from "../src/edit.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const show = (s) => JSON.stringify(s);
function edit(why, content, oldStr, newStr, want, { all = false, count, placed = newStr } = {}) {
  let got;
  try {
    got = applyEdit(content, oldStr, newStr, all, "notes.md");
  } catch (e) {
    fail(`${why}: refused with "${String(e.message).split("\n")[0]}"`);
  }
  if (got.text !== want) fail(`${why}: got ${show(got.text)}, not ${show(want)}`);
  if (count !== undefined && got.replacements !== count) fail(`${why}: reported ${got.replacements} replacements, not ${count}`);
  if (got.text.slice(got.firstStart, got.firstEnd) !== placed) fail(`${why}: the place reported for the new text holds ${show(got.text.slice(got.firstStart, got.firstEnd))}`);
}
function refused(why, content, oldStr, pattern, all = false) {
  let got;
  try {
    got = applyEdit(content, oldStr, "X", all, "notes.md");
  } catch (e) {
    if (pattern && !pattern.test(e.message)) fail(`${why}: the message is ${show(e.message)}`);
    return;
  }
  fail(`${why}: not refused, and gave ${show(got.text)}`);
}

const before = "Well… it was late — very late. ";
edit("wide characters before the match", `${before}She said “go home”. Then rain.`, 'She said "go home".', "She left.", `${before}She left. Then rain.`);
edit("wide characters inside the match", "A. He paused… then spoke — softly. B.", "He paused... then spoke -- softly.", "He spoke.", "A. He spoke. B.");
edit("a match that ends in a wide character", "So… and so… Next.", "and so...", "so", "So… so Next.");
edit("a match that begins with a wide character", "One … two — three.", "... two", "2", "One 2 — three.");
edit("the old text typed with the wide character, the file without", "Wait -- it's here... now.", "it’s here… now.", "it is.", "Wait -- it is.");
edit("wide characters after the match", "It’s one thing. Another…", "It's one thing.", "It is.", "It is. Another…");
edit("no-break spaces", "a … 10\u00a0km from here", "10 km", "5 miles", "a … 5 miles from here");
edit("every match", "“a”… “a” — “a”", '"a"', "b", "b… b — b", { all: true, count: 3 });
edit("several lines", "x…\ny — z\n“q” …\nend\n", 'y -- z\n"q" ...', "Y", "x…\nY\nend\n");
edit("emoji and accents before the match", "🙂 é… “x” y", '"x"', "z", "🙂 é… z y");
edit("lines indented otherwise, after wide characters", "a… b — c\n\n    “one”\n    two…\nend\n", '"one"\n  two...', "    1", "a… b — c\n\n        1\nend\n", { placed: "        1" });
edit("an exact match goes first", 'say “a” … say "a"', '"a"', "b", 'say “a” … say b');

refused("the lines of several matches", "… … … …\n— — — —\n“a”\nb\n“a”\n", '"a"', /lines 3, 5\)/);
refused("a match that ends inside “…”", "Wait… done", "Wait.", undefined);
refused("a match that begins inside “…”", "Wait… done", ". done", undefined);
refused("a match inside “—”", "a—b", "-b", undefined);
edit("a match inside “…” is passed over", "Hm… no. It's ‘no’.", ". It's 'no'", "!", "Hm… no!.");

const dir = await mkdtemp(join(tmpdir(), "edit-check-"));
try {
  const path = join(dir, "notes.md");
  await writeFile(path, "Intro… and — more.\r\nHe said “yes”.\r\nLast…\r\n");
  await editFile(path, { path, old_string: 'He said "yes".\nLast...', new_string: "Done.\nEnd" });
  const got = await readFile(path, "utf8");
  if (got !== "Intro… and — more.\r\nDone.\r\nEnd\r\n") fail(`a CRLF file: got ${show(got)}`);
  await editFile(path, { path, old_string: "and -- more.", new_string: "x" });
  if ((await readFile(path, "utf8")) !== "Intro… x\r\nDone.\r\nEnd\r\n") fail(`a second edit: got ${show(await readFile(path, "utf8"))}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
