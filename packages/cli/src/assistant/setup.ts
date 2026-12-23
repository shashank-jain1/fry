import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Speaker, SystemVoice } from "@fry/live";
import type { AssistantConfig } from "./assistant.js";
import type { AskAbout } from "./policy.js";

/** `fry hey setup`: a few questions about how the assistant should be, each with a good answer already picked. */

export interface Choice<T> {
  label: string;
  hint?: string;
  value: T;
}

/** Asks in the terminal; undefined means the user left. */
export interface Asker {
  choose<T>(question: string, choices: readonly Choice<T>[], opts?: { at?: number; note?: string; onMove?(value: T): void }): Promise<T | undefined>;
  text(question: string, initial: string): Promise<string | undefined>;
  /** Whether the last question was left without an answer: "undefined" can be one of its values. */
  left(): boolean;
}

export interface SetupHost {
  ask: Asker;
  print(line: string): void;
  config: AssistantConfig;
  voices(): Promise<SystemVoice[]>;
  speaker(voice: string | undefined): Speaker;
  /** The model Fry uses when the assistant has none of its own. */
  model?: string;
  /** Whether it can hear on this computer, so listen for its name at all. */
  local: boolean;
  /** Whether starting at login is offered. */
  login: boolean;
  /** Whether there is a Gemini key; undefined where Gemini Live cannot be used. */
  gemini?: boolean;
}

export interface SetupAnswers {
  config: AssistantConfig;
  login: boolean;
}

const QUIET = "\u0000quiet";
const CLAUDE = "agent/claude";

/** Undefined when the user left: nothing is to be changed then. */
export async function askSetup(host: SetupHost): Promise<SetupAnswers | undefined> {
  const { ask, config } = host;
  const next: AssistantConfig = { ...config };
  const at = <T>(choices: readonly Choice<T>[], value: T) => Math.max(0, choices.findIndex((c) => c.value === value));

  // ── its voice ──
  const voices = await host.voices();
  const choices: Choice<string | undefined>[] = [
    ...voices.slice(0, 12).map((v) => ({ label: v.name, hint: v.about, value: v.name as string | undefined })),
    { label: "The computer's own voice", hint: "as chosen in the system's settings", value: undefined },
    { label: "No voice", hint: "replies are shown, not spoken", value: QUIET },
  ];
  let speaking: Speaker | undefined;
  let soon: NodeJS.Timeout | undefined;
  const hush = () => {
    clearTimeout(soon);
    speaking?.cancel();
    speaking = undefined;
  };
  const voice = await ask.choose("Which voice should Fry have?", choices, {
    at: config.speak === false ? choices.length - 1 : config.voice ? at(choices, config.voice) : voices.length > 0 ? 0 : at(choices, undefined),
    note: `Move to a voice to hear it.${process.platform === "darwin" ? " More natural ones: System Settings › Accessibility › Spoken Content › System Voice › Manage Voices." : ""}`,
    onMove: (v) => {
      hush();
      if (v === QUIET) return;
      // Not each one that is only passed on the way down.
      soon = setTimeout(() => {
        speaking = host.speaker(v);
        void speaking.say("Hi, I'm Fry. What can I do for you?");
      }, 250);
    },
  });
  hush();
  // Undefined is also the computer's own voice, so leaving is told apart by the asker.
  if (voice === undefined && ask.left()) return undefined;
  delete next.voice;
  delete next.speak;
  if (voice === QUIET) next.speak = false;
  else if (voice !== undefined) next.voice = voice;

  // ── how much it asks ──
  const levels: Choice<AskAbout>[] = [
    { label: "Automatic", hint: "it just does it, and asks only before it sends, deletes, buys or installs", value: "risky" },
    { label: "Careful", hint: "also asks before commands, and before it changes your files", value: "changes" },
    { label: "Manual", hint: "asks before every step", value: "everything" },
    { label: "Hands off", hint: "never asks, also not before it sends, deletes, buys or installs", value: "nothing" },
  ];
  let level = await ask.choose("How freely may Fry work?", levels, { at: at(levels, config.ask ?? "risky") });
  if (level === undefined) return undefined;
  if (level === "nothing" && config.ask !== "nothing") {
    const sure = await ask.choose(
      "Never ask at all?",
      [
        { label: "No, ask before those", value: false },
        { label: "Yes, never ask", value: true },
      ],
      { note: "A word it misheard, or a trick hidden in a web page or a mail, could then send, delete or buy something, and it cannot always be undone." },
    );
    if (sure === undefined) return undefined;
    if (!sure) level = "risky";
  }
  next.ask = level;

  // ── how much it says ──
  if (next.speak !== false) {
    const replies: Choice<"needed" | "always">[] = [
      { label: "Only when it matters", hint: "answers, problems and questions; what you order is just done", value: "needed" },
      { label: "After everything", hint: "it also says what it did", value: "always" },
    ];
    const much = await ask.choose("When should it speak?", replies, { at: at(replies, config.replies ?? "needed") });
    if (much === undefined) return undefined;
    next.replies = much;
  }

  // ── who understands ──
  if (host.local && host.gemini !== undefined) {
    const engines: Choice<"local" | "gemini">[] = [
      { label: "On this computer", hint: "nothing you say leaves it", value: "local" },
      { label: "Gemini Live", hint: `understands better, answers in a natural voice${host.gemini ? "" : "; needs a free key"}`, value: "gemini" },
    ];
    const engine = await ask.choose("How should Fry understand you?", engines, {
      at: at(engines, config.engine ?? "local"),
      note: "Fry's name is always listened for on this computer. With Gemini Live, what the microphone hears from its name until the light goes out is sent to Google. On Google's free plan people there may listen to it and it may be used to improve their products, so say nothing private; you must be 18 or older.",
    });
    if (engine === undefined) return undefined;
    next.engine = engine;
    if (engine === "gemini" && !host.gemini) host.print("Get a free key at aistudio.google.com/apikey, then run `fry auth set gemini` and paste it there. Until then Fry understands you on this computer.\n");
  }

  // ── when it listens ──
  delete next.listen;
  if (host.local) {
    const name = title(config.names?.[0] ?? "fry");
    const names: Choice<string>[] = [
      { label: "Hey Fry", value: "fry" },
      { label: "Hey Computer", hint: "a common word, so it is understood most surely", value: "computer" },
      ...(["fry", "computer"].includes(name.toLowerCase()) ? [] : [{ label: `Hey ${name}`, hint: "as now", value: name.toLowerCase() }]),
      { label: "Another name…", value: "\u0000other" },
      { label: "No name", hint: "it listens only after the shortcut key; the microphone is off until then", value: "\u0000key" },
    ];
    let called = await ask.choose("What do you say to wake it?", names, { at: config.listen === "hotkey" ? names.length - 1 : at(names, name.toLowerCase()) });
    if (called === undefined) return undefined;
    if (called === "\u0000other") {
      const typed = await ask.text("Its name", name);
      if (typed === undefined) return undefined;
      called = typed.toLowerCase().replace(/^hey\s+/, "").replace(/[^\p{L}\p{N} '-]/gu, "").trim() || name.toLowerCase();
    }
    if (called === "\u0000key") next.listen = "hotkey";
    else if (called !== name.toLowerCase()) next.names = [called];
  }

  // ── how it looks ──
  const looks: Choice<"glow" | "orb">[] = [
    { label: "Light around the whole screen", value: "glow" },
    { label: "A small orb at the bottom", value: "orb" },
  ];
  const look = await ask.choose("How should it show that it listens?", looks, { at: at(looks, config.look ?? "glow") });
  if (look === undefined) return undefined;
  next.look = look;

  // ── its model ──
  const now = config.model ?? host.model;
  if (now?.startsWith(CLAUDE)) {
    const models: Choice<string>[] = [
      { label: "Fast and sure", hint: "Claude Sonnet", value: `${CLAUDE}/sonnet` },
      { label: "Fastest", hint: "Claude Haiku: a little quicker, and more often wrong with long tasks", value: `${CLAUDE}/haiku` },
      { label: "Most thorough", hint: "Claude Opus: slower to start", value: `${CLAUDE}/opus` },
    ];
    const model = await ask.choose("What matters most to you?", models, { at: at(models, now) });
    if (model === undefined) return undefined;
    next.model = model;
  }

  let login = false;
  if (host.login) {
    const yes = await ask.choose("Start Hey Fry when you log in?", [
      { label: "Yes", hint: "also adds it to your apps", value: true },
      { label: "No", value: false },
    ]);
    if (yes === undefined) return undefined;
    login = yes;
  }
  next.setUp = true;
  return { config: next, login };
}

export const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Lists with the arrow keys, drawn where the cursor is. */
export function terminalAsker(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout): Asker {
  let left = false;
  const keys = <T>(onKey: (key: string, done: (value: T | undefined) => void) => void) =>
    new Promise<T | undefined>((resolve) => {
      const wasRaw = input.isRaw === true;
      input.setRawMode(true);
      input.resume();
      input.setEncoding("utf8");
      const onData = (data: string) => {
        // Several keys can arrive at once.
        for (const key of data.match(/\u001b\[[A-D]|\u001b|[\s\S]/g) ?? []) {
          let over = false;
          onKey(key, (value) => {
            over = true;
            input.off("data", onData);
            input.setRawMode(wasRaw);
            input.pause();
            resolve(value);
          });
          if (over) return;
        }
      };
      input.on("data", onData);
    });
  const dim = (s: string) => `\u001b[2m${s}\u001b[22m`;
  const bold = (s: string) => `\u001b[1m${s}\u001b[22m`;
  const cut = (s: string, room: number) => (s.length > room ? `${s.slice(0, Math.max(0, room - 1))}…` : s);
  return {
    left: () => left,
    async choose(question, choices, opts = {}) {
      let at = Math.min(choices.length - 1, Math.max(0, opts.at ?? 0));
      let drawn = 0;
      const width = () => Math.max(20, output.columns ?? 80);
      const note = opts.note ? wrap(opts.note, width() - 2) : [];
      const draw = (final = false) => {
        const lines = final
          ? [`${bold(question)} ${choices[at]!.label}`]
          : [
              bold(question),
              ...note.map(dim),
              ...choices.map((c, i) => {
                const label = cut(c.label, width() - 4);
                const room = width() - label.length - 6;
                return `${i === at ? "\u001b[36m❯ " : "  "}${label}${i === at ? "\u001b[39m" : ""}${c.hint && room > 8 ? `  ${dim(cut(c.hint, room))}` : ""}`;
              }),
            ];
        output.write(`${drawn > 0 ? `\u001b[${drawn}A` : ""}\r\u001b[J${lines.join("\n")}\n${final ? "\n" : ""}`);
        drawn = lines.length;
      };
      output.write("\u001b[?25l");
      draw();
      opts.onMove?.(choices[at]!.value);
      left = false;
      const picked = await keys<number>((key, done) => {
        const was = at;
        if (key === "\u001b[A" || key === "k") at = (at + choices.length - 1) % choices.length;
        else if (key === "\u001b[B" || key === "j" || key === "\t") at = (at + 1) % choices.length;
        else if (/^[1-9]$/.test(key) && Number(key) <= choices.length) at = Number(key) - 1;
        else if (key === "\r" || key === "\n") return done(at);
        else if (key === "\u001b" || key === "\u0003" || key === "q") return done(undefined);
        // Space plays the same voice again.
        else if (key !== " ") return;
        if (at !== was) draw();
        opts.onMove?.(choices[at]!.value);
      });
      output.write("\u001b[?25h");
      if (picked === undefined) {
        left = true;
        return undefined;
      }
      draw(true);
      return choices[picked]!.value;
    },
    async text(question, initial) {
      let value = "";
      const draw = () => output.write(`\r\u001b[J${bold(question)} ${value || dim(initial)}`);
      draw();
      left = false;
      const typed = await keys<string>((key, done) => {
        if (key === "\r" || key === "\n") return done(value.trim() || initial);
        if (key === "\u001b" || key === "\u0003") return done(undefined);
        if (key === "\u007f" || key === "\b") value = value.slice(0, -1);
        else if (key >= " " && !key.startsWith("\u001b") && value.length < 30) value += key;
        draw();
      });
      output.write("\n\n");
      if (typed === undefined) left = true;
      return typed;
    },
  };
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return line ? [...lines, line] : lines;
}

/** Run a program the user said yes to, showing what it prints. */
export function runShown(file: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

export const MODEL_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin";
/** It knows other languages. */
export const MODEL_URL_ALL = MODEL_URL.replace("base.en", "base");
const MODEL_ALL_SHA256 = "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe";
const MODEL_SHA256 = "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002";

/** The speech model, kept only when it is the one Fry was tested with. */
export async function downloadModel(file: string, download: (args: string[]) => Promise<boolean> = (args) => runShown("curl", args), expected = file.endsWith(".en.bin") ? MODEL_SHA256 : MODEL_ALL_SHA256): Promise<string | undefined> {
  const part = `${file}.part`;
  mkdirSync(dirname(file), { recursive: true });
  try {
    if (!(await download(["-L", "--fail", "--progress-bar", "-o", part, file.endsWith(".en.bin") ? MODEL_URL : MODEL_URL_ALL]))) return "The download did not finish.";
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(part)) hash.update(chunk as Buffer);
    if (hash.digest("hex") !== expected) return "What arrived is not the file Fry knows, so it was not kept.";
    renameSync(part, file);
    return undefined;
  } finally {
    rmSync(part, { force: true });
  }
}
