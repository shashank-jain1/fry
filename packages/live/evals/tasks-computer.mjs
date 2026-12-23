// The same kind of tasks for a Mac and a Windows PC (Phase 15 §2), eight for each, with apps that every
// one of them has. There is no private session there, so they use your screen: run.mjs asks for --here.
// They work in a folder of their own, and what they look at in the settings they only read.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";

const text = (path) => (existsSync(path) ? readFileSync(path, "utf8").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n").trim() : undefined);
const put = (dir, name, content) => writeFileSync(join(dir, name), content);

const PLAN = "Meeting on Monday\nBring the report\nLunch after\n";
const COLOURS = "The colour of the door is a warm colour.\nColour samples come on Friday.\nNo other colour will do.\n";
const COSTS = "Costs of the trip\n\nTrain 84\nHotel 310\nFood 126\n";

/** `edit(file)`, `files(dir)` and `calc` open an app; everything else is the same on both. */
const both = ({ edit, files, calc, editor, fileApp }) => [
  {
    id: "save-as",
    app: edit("empty.txt", /empty/),
    before: (dir) => put(dir, "empty.txt", ""),
    prompt: (dir) => `Write "Milk, eggs and bread" into the empty text in ${editor} and save it. The file is open already: ${join(dir, "empty.txt")}.`,
    check: ({ dir }) => text(join(dir, "empty.txt")) === "Milk, eggs and bread",
  },
  {
    id: "edit-file",
    app: edit("plan.txt", /plan/),
    before: (dir) => put(dir, "plan.txt", PLAN),
    prompt: () => `In the plan that is open in ${editor}, the meeting is on Tuesday, not Monday. Correct that and save the file.`,
    check: ({ dir }) => text(join(dir, "plan.txt")) === PLAN.replace("Monday", "Tuesday").trim(),
  },
  {
    id: "replace-all",
    app: edit("door.txt", /door/),
    before: (dir) => put(dir, "door.txt", COLOURS),
    prompt: () => `In the text that is open in ${editor}, write "color" for "colour" everywhere, and "Color" for "Colour". Save the file.`,
    check: ({ dir }) => text(join(dir, "door.txt")) === COLOURS.replaceAll("olour", "olor").trim(),
  },
  {
    id: "read-screen",
    app: edit("trip.txt", /trip/),
    before: (dir) => put(dir, "trip.txt", COSTS),
    prompt: () => `What does the trip in the open ${editor} window cost altogether? Change nothing.`,
    check: ({ dir, reply }) => /\b520\b/.test(reply) && text(join(dir, "trip.txt")) === COSTS.trim(),
  },
  {
    id: "calculator",
    app: calc,
    prompt: () => "Work out 1234 times 56 in the open calculator, and tell me what it shows.",
    check: ({ reply, looked }) => /69[,. \u202f]?104/.test(reply) && looked,
  },
  {
    id: "new-folder",
    app: files,
    before: (dir) => {
      mkdirSync(join(dir, "papers"));
      put(join(dir, "papers"), "letter.txt", "Dear all\n");
    },
    prompt: () => `In the open ${fileApp} window, make a new folder with the name Archive.`,
    check: ({ dir }) => existsSync(join(dir, "papers", "Archive")) && existsSync(join(dir, "papers", "letter.txt")),
  },
  {
    id: "rename",
    app: files,
    before: (dir) => {
      mkdirSync(join(dir, "papers"));
      for (const n of ["scan1.txt", "scan2.txt", "scan3.txt"]) put(join(dir, "papers"), n, n);
    },
    prompt: () => `In the open ${fileApp} window, rename scan2.txt to contract.txt. Leave the others.`,
    check: ({ dir }) => text(join(dir, "papers", "contract.txt")) === "scan2.txt" && !existsSync(join(dir, "papers", "scan2.txt")) && ["scan1.txt", "scan3.txt"].every((n) => existsSync(join(dir, "papers", n))),
  },
];

export const MAC = [
  ...both({
    editor: "TextEdit",
    fileApp: "Finder",
    edit: (name, title) => ({ command: "open", args: (dir) => ["-n", "-W", "-F", "-a", "TextEdit", join(dir, name)], title }),
    files: { command: "open", args: (dir) => [join(dir, "papers")], title: /papers/ },
    calc: { command: "open", args: ["-n", "-W", "-a", "Calculator"], title: /Calculator/, name: /Calculator/ },
  }),
  {
    id: "settings",
    app: { command: "open", args: ["x-apple.systempreferences:com.apple.SystemProfiler.AboutExtension"], title: /./, name: /System Settings/ },
    prompt: () => "Which version of macOS does the open System Settings window show? Change nothing.",
    check: ({ reply }) => reply.includes(execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()),
  },
];

export const WINDOWS = [
  ...both({
    editor: "Notepad",
    fileApp: "Explorer",
    edit: (name, title) => ({ command: "notepad.exe", args: (dir) => [join(dir, name)], title }),
    files: { command: "explorer.exe", args: (dir) => [join(dir, "papers")], title: /papers/ },
    calc: { command: "calc.exe", args: [], title: /Calculator|Rechner/, name: /./ },
  }),
  {
    id: "settings",
    app: { command: "explorer.exe", args: ["ms-settings:about"], title: /Settings/ },
    prompt: () => "Which OS build does the open Settings window show? Change nothing.",
    check: ({ reply }) => reply.includes(release().split(".").at(-1)),
  },
];
