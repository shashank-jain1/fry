import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heyCommand } from "../src/cli.js";
import { Learned } from "../src/learn.js";

const root = mkdtempSync(join(tmpdir(), "learn-check-"));
const fail = (why) => {
  rmSync(root, { recursive: true, force: true });
  console.error(why);
  process.exit(1);
};
let n = 0;
let clock = 1_000_000;

/** Every change by another program gets a time of its own, whatever the clock of the file system can tell apart. */
let stamp = 1_600_000_000;
const touched = (file) => utimesSync(file, ++stamp, stamp);
const lines = (file) => heyCommand(["learned"], file);

/** A running Fry that knows a note, a taught way, a way by habit, a misheard word and an app. */
function running() {
  const file = join(root, `${++n}`, "learned.json");
  const fry = new Learned(file, { now: () => (clock += 1000) });
  fry.note("old note");
  fry.teach("old way", "open Netflix");
  for (let i = 0; i < 2; i++) {
    fry.heard("fire up the browser");
    fry.did("fire up the browser", { do: "open", what: "firefox" });
  }
  fry.heard("open slag");
  fry.heard("no, I said open slack");
  fry.heard("what time is it");
  return { file, fry };
}

/** All the ways in which Fry learns, or notes that it was wrong. `leaves` is what must be there after. */
const LEARNS = {
  "a note": { does: (fry) => fry.note("new note"), leaves: /new note/ },
  "a taught way": { does: (fry) => fry.teach("new way", "open Mail"), leaves: /new way/ },
  "something done": { does: (fry) => fry.did("show me the letters", { do: "url", url: "https://mail.example" }), leaves: /show me the letters/ },
  "something opened": { does: (fry) => fry.did("bring up my music", { do: "open", what: "spotify" }), leaves: /bring up my music/ },
  "an app used": { does: (fry) => fry.used("calendar"), leaves: /^/ },
  "a correction": {
    does: (fry) => {
      fry.heard("open spotty five");
      fry.heard("no, I said open spotify");
    },
    leaves: /"spotty five"/,
  },
};

for (const [name, { does, leaves }] of Object.entries(LEARNS)) {
  {
    const { file, fry } = running();
    if (heyCommand(["forget", "1"], file) !== "Forgotten.") fail("forget does not find line 1");
    touched(file);
    does(fry);
    if (/old note/.test(lines(file))) fail(`a line forgotten in a terminal is back after ${name}`);
    if (!/old way/.test(lines(file))) fail(`after a line was forgotten, ${name} loses the others`);
    if (!leaves.test(lines(file))) fail(`after a line was forgotten, ${name} is not learned`);
  }
  {
    const { file, fry } = running();
    heyCommand(["forget", "all"], file);
    touched(file);
    does(fry);
    if (/old note|old way|browser|slag/.test(lines(file)) || JSON.parse(readFileSync(file, "utf8")).apps.firefox) fail(`everything was forgotten in a terminal, and is back after ${name}`);
  }
  {
    const { file, fry } = running();
    rmSync(file);
    does(fry);
    if (!existsSync(file)) fail(`after the file was deleted, ${name} is not saved`);
    if (/old note|old way|browser|slag/.test(lines(file)) || JSON.parse(readFileSync(file, "utf8")).apps.firefox) fail(`the file was deleted, and what was in it is back after ${name}`);
    if (!leaves.test(lines(file))) fail(`after the file was deleted, ${name} is not learned`);
  }
  {
    // By hand: one note changed, one added.
    const { file, fry } = running();
    const data = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...data, notes: ["by hand"], ways: [] }));
    touched(file);
    does(fry);
    if (/old note|old way/.test(lines(file)) || !/by hand/.test(lines(file))) fail(`what was changed in the file by hand is lost after ${name}`);
  }
  {
    // Half edited.
    const { file, fry } = running();
    const whole = readFileSync(file, "utf8");
    const half = whole.slice(0, whole.length - 20);
    writeFileSync(file, half);
    touched(file);
    does(fry);
    if (readFileSync(file, "utf8") !== half) fail(`a file in the middle of being edited is written over by ${name}`);
    if (!/old note/.test(fry.about()) || fry.know("old way").means !== "open Netflix") fail(`while the file is being edited, ${name} makes Fry forget what it knew`);
    writeFileSync(file, whole.replace("old note", "mended note"));
    touched(file);
    does(fry);
    if (!/mended note/.test(lines(file)) || /old note/.test(lines(file))) fail(`a file that was edited is not taken over by ${name}`);
  }
}

// A command that went wrong takes back what was learned for it, and only that.
{
  const { file, fry } = running();
  fry.heard("show me the letters");
  fry.did("show me the letters", { do: "url", url: "https://mail.example" });
  heyCommand(["forget", "1"], file);
  touched(file);
  fry.heard("no, show me the weather");
  if (/old note/.test(lines(file))) fail("a line forgotten in a terminal is back after Fry was told that it was wrong");
  if (/show me the letters/.test(lines(file))) fail("Fry was told that it was wrong, and still keeps what it did");
}

// What was forgotten is not used either.
{
  const { file, fry } = running();
  rmSync(file);
  if (fry.know("old way").means || fry.know("fire up the browser").does) fail("after the file was deleted, Fry still uses what was in it");
  if (fry.about() !== "" || fry.list().length || fry.favourites.length) fail("after the file was deleted, Fry still tells the model what was in it");
}

// No file can be written: it remembers until it is stopped.
for (const blocked of ["folder", "file"]) {
  const at = join(root, blocked);
  // A file where the folder should be, or a folder in the way of the new file.
  if (blocked === "folder") writeFileSync(at, "not a folder");
  else mkdirSync(join(at, "learned.json.new", "x"), { recursive: true });
  const fry = new Learned(join(at, "learned.json"));
  fry.note("first");
  fry.teach("movie time", "open Netflix");
  fry.note("second");
  if (!/first[\s\S]*second/.test(fry.about()) || fry.know("movie time").means !== "open Netflix") fail("when the file cannot be written, Fry forgets what it learned while it runs");
}
rmSync(root, { recursive: true, force: true });
