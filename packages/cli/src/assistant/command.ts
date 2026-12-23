import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Session } from "@fry/core";
import { addressed, commandTranscriber, hearName, type HelperApi, language, LANGUAGES, type LiveConfig, liveMissing, Mouth, type Routines, speakLanguage, type Speaker, startHelper, systemSpeaker, systemVoices, type Transcriber } from "@fry/live";
import { Assistant, type AssistantOptions, type AssistantConfig, type AssistantState } from "./assistant.js";
import { installedApps } from "./apps.js";
import { Learned } from "./learn.js";
import { type Asker, askSetup, downloadModel, MODEL_URL, MODEL_URL_ALL, runShown, title } from "./setup.js";
import { findNeural, NEURAL, neuralSpeaker, type NeuralSpeaker, neuralSteps } from "./neural.js";
import { type SystemControl, systemControl } from "./system.js";
import { findWhisper, onPath, staysLocal, type WhisperServer, whisperServer } from "./whisper.js";

/** `fry hey` (Phase 10): run the assistant, or reach the one that is running. */

export const HEY_USAGE = `fry hey                 Run the assistant in this terminal: say "Hey Fry", or press the hotkey
fry hey start           The same, in the background
fry hey "<request>"     Ask the running assistant, as if you had said it
fry hey talk            Listen now, without the name
fry hey status          Whether it is running, and what it hears with
fry hey stop            Stop it
fry hey test            Show what Fry hears for 20 seconds, to find out why it does not wake
fry hey speakers        Whether Fry takes its own voice from the loudspeakers for yours
fry hey voice           How to get a natural voice, made on this computer
fry hey language [xx]   Speak with it in another language: es, fr, de, it, pt, hi, or en
fry hey learned         What it has learned from what you say to it
fry hey forget <n|all>  Forget one line of that, or everything
fry hey setup           Choose its voice, how much it asks, its name and its look, and get what it needs to hear`;

interface HeyInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: number;
  hears: string;
  standby: boolean;
  names: string[];
}

const infoFile = (dataDir: string) => join(dataDir, "assistant", "hey.json");
const learnedFile = (dataDir: string) => join(dataDir, "assistant", "learned.json");
export const heyLog = (dataDir: string) => join(dataDir, "assistant", "hey.log");

/** The running assistant, if its process is still there. */
export function runningHey(dataDir: string): HeyInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(infoFile(dataDir), "utf8")) as HeyInfo;
    process.kill(info.pid, 0);
    return info;
  } catch {
    return undefined;
  }
}

async function call(info: HeyInfo, path: string, body?: string): Promise<{ state?: AssistantState }> {
  const res = await fetch(`http://127.0.0.1:${info.port}/${path}`, { method: "POST", headers: { authorization: `Bearer ${info.token}` }, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`The assistant answered ${res.status}.`);
  return (await res.json()) as { state?: AssistantState };
}

/**
 * The door for `fry hey talk` and the shortcuts: this computer only, and only with the token in a
 * file the user alone can read. A web page cannot get in: it does not know the token.
 */
export async function heyServer(token: string, on: { talk(): void; stop(): void; say(text: string): void; state(): AssistantState }): Promise<Server> {
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer((req, res) => {
    const given = Buffer.from(req.headers.authorization ?? "");
    if (req.method !== "POST" || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    req.on("data", (b: Buffer) => {
      body += b.toString();
      if (body.length > 10_000) req.destroy();
    });
    req.on("end", () => {
      const path = (req.url ?? "").slice(1);
      if (path === "talk") on.talk();
      else if (path === "say" && body.trim()) on.say(body.trim());
      else if (path !== "stop" && path !== "status") return void res.writeHead(404).end();
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ state: on.state() }), () => path === "stop" && on.stop());
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server;
}

const modelName = () => (language() ? "ggml-base.bin" : "ggml-base.en.bin");
const spoken = () => Object.keys(LANGUAGES).find((k) => LANGUAGES[k] === language());

/** What it speaks with. */
function speakerFor(ctx: HeyContext, voice: string | undefined, helper?: HelperApi, log?: (line: string) => void): Speaker {
  if (ctx.speaker) return ctx.speaker;
  const pace = ctx.config.pace ? { pace: ctx.config.pace } : {};
  const found = voice === NEURAL ? findNeural(ctx.dataDir) : undefined;
  const lang = spoken();
  const own = systemSpeaker(helper, { ...(voice && voice !== NEURAL ? { voice } : {}), ...(lang ? { language: lang } : {}), ...pace });
  if (voice === NEURAL && !found) log?.("The natural voice is not installed for this language: `fry hey voice` shows how.");
  return found ? neuralSpeaker(found, own, { ...pace, ...(log ? { log } : {}) }) : own;
}

/** `fry hey language es`: from the next start on it hears, asks and answers in Spanish. */
async function languageCommand(ctx: HeyContext, code: string | undefined): Promise<number> {
  const { print } = ctx;
  const all = Object.entries(LANGUAGES);
  if (!code) {
    print(`Fry understands ${language()?.name ?? "English"}. Others: ${all.map(([c, l]) => `${c} (${l.own})`).join(", ")}, en.`);
    return 0;
  }
  const key = code.toLowerCase();
  const found = all.find(([c, l]) => c === key || l.name.toLowerCase() === key || l.own.toLowerCase() === key)?.[0] ?? (key === "en" || key === "english" ? "en" : undefined);
  if (!found || !ctx.save) {
    print(`Fry does not know "${code}". It knows ${all.map(([c, l]) => `${c} (${l.name})`).join(", ")} and en.`);
    return 1;
  }
  speakLanguage(found);
  const { language: _was, voice, ...config } = ctx.config;
  // A voice speaks one language. The natural one is chosen by it.
  const chosen = voice === NEURAL && findNeural(ctx.dataDir) ? NEURAL : (await systemVoices(found))[0]?.name;
  ctx.save({ ...config, ...(found !== "en" ? { language: found } : {}), ...(found === "en" || !chosen ? (voice === NEURAL ? { voice } : {}) : { voice: chosen }) });
  print(`Fry speaks ${language()?.name ?? "English"} from its next start on: \`fry hey stop\`, then \`fry hey start\`.${found !== "en" && !chosen ? ` This computer has no ${language()!.name} voice yet: add one in the system's settings, or see \`fry hey voice\`.` : ""}${found !== "en" ? " Its name stays \"Hey Fry\". Timers, volume and the like are instant in English only; in other languages the model does them." : ""}`);
  if (!canHear({ ...ctx, config })) {
    print("");
    return parts(ctx);
  }
  return 0;
}

/** `fry hey voice`: how to get the natural voice. Nothing is downloaded by Fry. */
function voiceParts(ctx: HeyContext): number {
  const found = findNeural(ctx.dataDir);
  ctx.print(
    found
      ? `The natural voice is here: ${found.voice}. ${ctx.config.voice === NEURAL ? "Fry speaks with it." : "`fry hey setup` chooses it."}`
      : `Fry can speak with a natural voice made on this computer: Piper, free software (GPL), which needs Python 3 and about 300 MB. Nothing you hear leaves the computer. To get it, run these in order:\n\n${neuralSteps(ctx.dataDir).map((s) => `  ${s}`).join("\n")}\n\nThen \`fry hey setup\` offers it. Other voices to choose from: rhasspy.github.io/piper-samples`,
  );
  return found ? 0 : 1;
}

/** `fry hey speakers`: whether Fry takes its own voice from the loudspeakers for yours, and hears you over it. */
async function speakerTest(ctx: HeyContext): Promise<number> {
  const { print } = ctx;
  const helper = ctx.helper ?? (await startHelper());
  const speaker = speakerFor(ctx, ctx.config.voice, helper);
  try {
    if (!Mouth.fits(helper) || !(await speaker.render?.("Hello."))) {
      print("With this voice Fry does not listen while it speaks, so it cannot hear itself, and you cannot speak over it. Esc makes it silent. `fry hey voice` shows a voice with which you can.");
      return 0;
    }
    let cut = false;
    const mouth = new Mouth(helper, () => (cut = true));
    const say = async (text: string) => {
      cut = false;
      const sound = await speaker.render!(text);
      await mouth.begin(true);
      mouth.push(sound!);
      await mouth.end();
      return cut;
    };
    try {
      await helper.listen({ source: ctx.live?.voice?.source ?? "default" });
      print("First, say nothing. Fry says three sentences at the loudness you use.");
      let self = 0;
      for (const text of ["This is how I sound when I tell you something.", "The meeting is on Thursday at half past three, in the small room upstairs.", "If I hear myself now, I would stop in the middle, and that would be a mistake."]) if (await say(text)) self++;
      print(self === 0 ? "✓ It did not take its own voice for yours." : `✗ It stopped ${self} of 3 times because it heard itself.`);
      print("Now speak while it does: say \"stop\" in the middle.");
      const heard = await say("I am going to talk for a while now, about nothing in particular, so that you have the time to say something. One, two, three, four, five, six, seven, eight, nine, ten, eleven, twelve.");
      print(heard ? "✓ It heard you, and was silent at once." : "✗ It did not notice you.");
      if (self > 0) print("Turn the loudspeakers down a little or move the microphone away from them; a headset always works.");
      else if (!heard) print("Speak louder or closer, or turn the loudspeakers down. The name and Esc work either way.");
      return self === 0 && heard ? 0 : 1;
    } finally {
      mouth.close();
      await helper.unlisten().catch(() => {});
    }
  } finally {
    if ("stop" in speaker) (speaker as NeuralSpeaker).stop();
    await helper.stop();
  }
}

/** What it hears with: the loaded server when there is one, else what live.voice.stt says. */
export function ears(live: LiveConfig | undefined, dataDir: string, fallback: () => Transcriber): { transcriber: Transcriber; server?: WhisperServer; standby: boolean } {
  const stt = live?.voice?.stt;
  // A server the user runs themself is used as it is.
  if (!stt?.baseUrl && (!stt || stt.command)) {
    const { program, model } = findWhisper(stt, dataDir);
    if (program && model) {
      const server = whisperServer({ program, model, ...((stt?.language ?? spoken()) ? { language: stt?.language ?? spoken()! } : {}) });
      return { transcriber: server, server, standby: true };
    }
    if (stt?.command?.length) return { transcriber: commandTranscriber(stt.command), standby: true };
  }
  return { transcriber: fallback(), standby: staysLocal(stt) };
}

export interface HeyContext {
  dataDir: string;
  config: AssistantConfig;
  live?: LiveConfig;
  print(line: string): void;
  notify(title: string, body: string): void;
  /** Speech to text when there is none on this computer; throws to say what is missing. */
  transcriber(): Transcriber;
  places?: AssistantOptions["places"];
  openSession(cwd: string, model?: string, about?: string, resume?: { id: string }): Promise<{ session: Session; dispose(): Promise<void> }>;
  jobsToday?(): string[];
  /** The user's routines and app cards. */
  routines?: Routines;
  cardsDir?: string;
  /** The Gemini key, when there is one. */
  geminiKey?(): string | undefined;
  /** Options for the background process, such as --profile. */
  argv?: string[];
  /** Asks in the terminal; unset when nobody is there to answer. */
  ask?: Asker;
  /** Keep the answers of setup. */
  save?(config: AssistantConfig): void;
  /** The model used when the assistant has none of its own. */
  model?: string;
  /** Start at login; unset where that is not known. */
  startAtLogin?(): Promise<void>;
  /** For tests. */
  helper?: HelperApi;
  speaker?: Speaker;
  system?: SystemControl;
  until?: Promise<void>;
}

export async function heyCommand(args: readonly string[], ctx: HeyContext): Promise<number> {
  const { print } = ctx;
  const [sub, ...rest] = args;
  speakLanguage(ctx.config.language);
  const running = runningHey(ctx.dataDir);
  if (rest.length === 0 && sub === "help") {
    print(HEY_USAGE);
    return 0;
  }
  if (rest.length === 0 && sub === "setup") return ctx.ask ? guided(ctx, ctx.ask) : parts(ctx);
  if (rest.length === 0 && sub === "test") return hearingTest(ctx);
  if (sub === "language" && rest.length <= 1) return languageCommand(ctx, rest[0]);
  if (rest.length === 0 && sub === "voice") return voiceParts(ctx);
  if (rest.length === 0 && sub === "speakers") return speakerTest(ctx);
  if (rest.length === 0 && sub === "learned") {
    const lines = new Learned(learnedFile(ctx.dataDir)).list();
    print(lines.length > 0 ? `${lines.map((l, i) => `${String(i + 1).padStart(3)}  ${l}`).join("\n")}\n\n\`fry hey forget <number>\` forgets one, \`fry hey forget all\` everything. It is all in ${learnedFile(ctx.dataDir)}.` : "It has learned nothing yet.");
    return 0;
  }
  if (sub === "forget" && rest.length === 1 && /^(?:all|\d+)$/.test(rest[0]!)) {
    const forgot = new Learned(learnedFile(ctx.dataDir)).forget(rest[0] === "all" ? "all" : Number(rest[0]));
    print(forgot ? "Forgotten." : "There is no such line. `fry hey learned` shows them.");
    return forgot ? 0 : 1;
  }
  if (rest.length === 0 && sub === "status") {
    if (!running) {
      print("The assistant is not running. Start it with `fry hey start`.");
      return 1;
    }
    const { state } = await call(running, "status");
    print(`Running (pid ${running.pid}) since ${new Date(running.startedAt).toLocaleString()}: ${state}. It hears with ${running.hears}. ${running.standby ? `Say "Hey ${title(running.names[0]!)}".` : "It listens only after the hotkey or `fry hey talk`."}`);
    return 0;
  }
  if (rest.length === 0 && sub === "stop") {
    if (!running) print("The assistant is not running.");
    else {
      await call(running, "stop");
      print("Stopped the assistant.");
    }
    return 0;
  }
  if (rest.length === 0 && (sub === "talk" || sub === "start")) {
    if (running) {
      if (sub === "talk") await call(running, "talk");
      else print(`The assistant is already running (pid ${running.pid}).`);
      return 0;
    }
    if (sub === "start") ctx = await firstTime(ctx);
    const started = await startInBackground(ctx);
    if (!started) return 1;
    if (sub === "talk") await call(started, "talk");
    return 0;
  }
  if (sub !== undefined) {
    const info = running ?? (await startInBackground(ctx));
    if (!info) return 1;
    await call(info, "say", args.join(" "));
    return 0;
  }
  if (running) {
    print(`The assistant is already running (pid ${running.pid}). \`fry hey stop\` stops it.`);
    return 1;
  }
  return run(await firstTime(ctx));
}

/** The first time somebody starts it by hand, it asks how it should be. Leaving that starts it as it is. */
async function firstTime(ctx: HeyContext): Promise<HeyContext> {
  if (!ctx.ask || ctx.config.setUp || process.env.FRY_HEY_TALK === "1") return ctx;
  ctx.print("Before the first start, a few questions. Enter takes what is marked, Esc skips them all.\n");
  const config = await choose(ctx, ctx.ask);
  if (config) return { ...ctx, config };
  ctx.print("Skipped. `fry hey setup` asks again.\n");
  return ctx;
}

/** Ask, and keep the answers. */
async function choose(ctx: HeyContext, ask: Asker): Promise<AssistantConfig | undefined> {
  const answers = await askSetup({
    ask,
    print: ctx.print,
    config: ctx.config,
    voices: async () => [...(findNeural(ctx.dataDir) ? [{ name: NEURAL, about: "the most natural, made on this computer" }] : []), ...(await systemVoices(language() ? ctx.config.language : "en"))],
    speaker: (voice) => speakerFor(ctx, voice),
    ...(ctx.model ? { model: ctx.model } : {}),
    local: canHear(ctx),
    login: ctx.startAtLogin !== undefined,
    ...(ctx.geminiKey ? { gemini: Boolean(ctx.geminiKey()) } : {}),
  });
  if (!answers) return undefined;
  ctx.save?.(answers.config);
  if (answers.login) await ctx.startAtLogin?.();
  return answers.config;
}

const canHear = (ctx: HeyContext) => {
  const { program, model } = findWhisper(ctx.live?.voice?.stt, ctx.dataDir);
  return (program !== undefined && model !== undefined) || staysLocal(ctx.live?.voice?.stt);
};

/** `fry hey setup` in a terminal: get what is missing, ask, and start it with the answers. */
async function guided(ctx: HeyContext, ask: Asker): Promise<number> {
  const { print } = ctx;
  if (!canHear(ctx)) {
    const found = findWhisper(ctx.live?.voice?.stt, ctx.dataDir);
    print("To hear you, Fry turns speech into text on this computer, so nothing you say leaves it.\n");
    if (!found.program && process.platform === "darwin" && onPath("brew")) {
      const yes = await ask.choose("Install whisper.cpp with Homebrew now?", [{ label: "Yes", hint: "brew install whisper-cpp", value: true }, { label: "No", value: false }]);
      if (yes === undefined) return left(print);
      if (yes && !(await runShown("brew", ["install", "whisper-cpp"]))) print("Homebrew could not install it.");
    }
    if (!found.model) {
      const yes = await ask.choose("Download the speech model now?", [{ label: "Yes", hint: "148 MB from huggingface.co, once", value: true }, { label: "No", value: false }]);
      if (yes === undefined) return left(print);
      const problem = yes ? await downloadModel(join(ctx.dataDir, "whisper", modelName())) : undefined;
      if (problem) print(problem);
    }
    if (!canHear(ctx)) {
      parts(ctx);
      print("");
    }
  }
  const config = await choose(ctx, ask);
  if (!config) return left(print);
  const running = runningHey(ctx.dataDir);
  if (!running) {
    const yes = await ask.choose("All set. Start Hey Fry now?", [{ label: "Yes", value: true }, { label: "No", value: false }]);
    if (!yes) {
      print("Saved. `fry hey start` starts it.");
      return 0;
    }
  } else {
    // It reads its settings when it starts.
    await call(running, "stop").catch(() => {});
    for (const end = Date.now() + 10_000; runningHey(ctx.dataDir) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
  }
  const started = await startInBackground({ ...ctx, config });
  if (!started) return 1;
  await call(started, "talk");
  print("It is listening now: tell it what you want done.");
  return 0;
}

function left(print: (line: string) => void): number {
  print("Left setup. No setting was changed.");
  return 1;
}

async function startInBackground(ctx: HeyContext): Promise<HeyInfo | undefined> {
  const main = process.argv[1];
  if (!main) throw new Error("Could not find Fry's own program.");
  mkdirSync(join(ctx.dataDir, "assistant"), { recursive: true });
  const log = openSync(heyLog(ctx.dataDir), "w", 0o600);
  const child = spawn(process.execPath, [main, ...(ctx.argv ?? []), "hey"], { detached: true, stdio: ["ignore", log, log], env: process.env, cwd: homedir(), windowsHide: true });
  let ended = false;
  child.on("exit", () => (ended = true));
  child.unref();
  const end = Date.now() + 60_000;
  while (Date.now() < end && !ended) {
    const info = runningHey(ctx.dataDir);
    if (info) {
      ctx.print(`The assistant is running in the background (pid ${info.pid}). ${info.standby ? `Say "Hey ${title(info.names[0]!)}".` : "Use the hotkey or `fry hey talk`."}`);
      return info;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  ctx.print(`The assistant did not start:\n${readFileSync(heyLog(ctx.dataDir), "utf8").trim().split("\n").slice(-6).join("\n")}`);
  return undefined;
}

async function run(ctx: HeyContext): Promise<number> {
  const { print } = ctx;
  const folder = join(ctx.dataDir, "assistant");
  const work = join(folder, "work");
  mkdirSync(work, { recursive: true });
  const log = (line: string) => print(`${new Date().toTimeString().slice(0, 8)} ${line}`);
  if (!ctx.helper) {
    const missing = liveMissing();
    if (missing.length > 0) {
      print(`The assistant cannot run here: it needs ${missing.join("; ")}.`);
      return 1;
    }
  }
  const heard = ears(ctx.live, ctx.dataDir, () => ctx.transcriber());
  const standby = heard.standby && ctx.config.listen !== "hotkey";
  // The model loads while the rest starts.
  const loaded = heard.server?.start();
  loaded?.catch(() => {});
  const helper = ctx.helper ?? (await startHelper({ onBuild: () => print("Building Fry's driver for this computer (once)…") }));
  const key = ctx.config.engine === "gemini" ? ctx.geminiKey?.() : undefined;
  if (ctx.config.engine === "gemini") print(key ? "After its name, Gemini Live hears you: what you say then goes to Google." : "Gemini Live is chosen, but there is no key for it. `fry auth set gemini` takes one, free at aistudio.google.com/apikey. Until then it understands you on this computer.");
  const mouth = speakerFor(ctx, ctx.config.voice, helper, log);
  if ("start" in mouth) void (mouth as NeuralSpeaker).start().catch(() => {});
  let assistant: Assistant | undefined;
  let door: Server | undefined;
  try {
    await loaded;
    assistant = new Assistant({
      config: ctx.config,
      ...(ctx.live ? { live: ctx.live } : {}),
      dataDir: ctx.dataDir,
      timersFile: join(folder, "timers.json"),
      cwd: work,
      helper,
      transcriber: heard.transcriber,
      speaker: mouth,
      system: ctx.system ?? systemControl(),
      standby,
      openSession: (about, resume) => ctx.openSession(resume?.cwd ?? work, ctx.config.model, about, resume),
      ...(ctx.places ? { places: ctx.places } : {}),
      learnedFile: learnedFile(ctx.dataDir),
      apps: () => installedApps(),
      ...(ctx.routines ? { routines: ctx.routines } : {}),
      ...(ctx.cardsDir ? { cardsDir: ctx.cardsDir } : {}),
      ...(key ? { gemini: { key } } : {}),
      notify: ctx.notify,
      log,
      ...(ctx.jobsToday ? { jobsToday: ctx.jobsToday } : {}),
    });
    await assistant.start();
    const me = assistant;
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const token = randomBytes(24).toString("hex");
    door = await heyServer(token, { talk: () => me.talk(), say: (t) => me.type(t), stop, state: () => me.state });
    const info: HeyInfo = { pid: process.pid, port: (door.address() as AddressInfo).port, token, startedAt: Date.now(), hears: heard.transcriber.name, standby, names: me.names };
    writeFileSync(infoFile(ctx.dataDir), JSON.stringify(info), { mode: 0o600 });
    print(
      standby
        ? `Say "Hey ${title(me.names[0]!)}". Listening with ${heard.transcriber.name}: nothing heard while it waits for its name leaves this computer. Ctrl+C stops it.`
        : heard.standby
          ? "It listens only when you press the hotkey or run `fry hey talk`; `fry hey setup` gives it a name to wake to. Ctrl+C stops it."
          : `Speech to text here is ${heard.transcriber.name}, a service on the internet, so Fry does not listen for its name. Press the hotkey or run \`fry hey talk\`, then speak. \`fry hey setup\` shows how to hear on this computer.`,
    );
    // Started by a click on its icon: the click meant "listen".
    if (process.env.FRY_HEY_TALK === "1") me.talk();
    helper.onEvent((e) => {
      if (e.event === "exit") stop();
    });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    await Promise.race([stopped, ...(ctx.until ? [ctx.until] : [])]);
    return 0;
  } finally {
    if (runningHey(ctx.dataDir)?.pid === process.pid) rmSync(infoFile(ctx.dataDir), { force: true });
    door?.closeAllConnections();
    door?.close();
    if (assistant) await assistant.close();
    else await helper.stop();
    if ("stop" in mouth) (mouth as NeuralSpeaker).stop();
    heard.server?.stop();
  }
}

/**
 * `fry hey test`: what the microphone gives and what speech to text makes of it. The assistant
 * keeps nothing of what is not for it, so when it does not wake there is nothing to look at.
 */
async function hearingTest(ctx: HeyContext): Promise<number> {
  const { print } = ctx;
  const heard = ears(ctx.live, ctx.dataDir, () => ctx.transcriber());
  if (!heard.standby) {
    print(`Speech to text here is ${heard.transcriber.name}, a service on the internet, so Fry does not listen for its name. \`fry hey setup\` shows how to hear on this computer.`);
    return 1;
  }
  const names = (ctx.config.names ?? []).map((n) => n.trim()).filter(Boolean);
  if (names.length === 0) names.push("fry");
  print("Loading speech to text…");
  let helper: HelperApi | undefined;
  let loudest = -100;
  let floor = 0;
  let levels = 0;
  let utterances = 0;
  let woke = 0;
  let broke: string | undefined;
  let work: Promise<void> = Promise.resolve();
  try {
    await heard.server?.start();
    helper = ctx.helper ?? (await startHelper());
    let ended = () => {};
    const closed = new Promise<void>((resolve) => (ended = resolve));
    helper.onEvent((e) => {
      if (e.event === "level") {
        levels++;
        loudest = Math.max(loudest, e.db);
        floor = e.floor;
        print(`  ${"█".repeat(Math.max(0, Math.min(30, Math.round((e.db + 80) / 2)))).padEnd(30)} ${Math.round(e.db)} dB`);
      } else if (e.event === "listen-ended") {
        broke = e.error ?? "the microphone closed";
        ended();
      } else if (e.event === "speech-end") {
        utterances++;
        const wav = Buffer.from(e.wav, "base64");
        work = work.then(async () => {
          const plain = await heard.transcriber.transcribe(wav);
          const named = addressed(plain, names) ? plain : await hearName(heard.transcriber, wav, plain, names);
          if (named) woke++;
          print(`Heard: "${named ?? plain}"  ${named ? "✓ that wakes Fry" : "✗ not its name"}`);
        }).catch((error: unknown) => print(`Speech to text failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
    const { microphone } = await helper.listen({ source: ctx.live?.voice?.source ?? "default", levelMs: 1000 });
    print(`${microphone ? `Microphone: ${microphone}\n` : ""}Say "Hey ${title(names[0]!)}, what time is it?" a few times, for 20 seconds. What is heard shows here only, and is not kept.`);
    await Promise.race([closed, ctx.until ?? new Promise((r) => setTimeout(r, 20_000))]);
    await helper.unlisten().catch(() => {});
    await work;
  } finally {
    await helper?.stop();
    heard.server?.stop();
  }
  const settings = process.platform === "darwin" ? "System Settings › Sound › Input" : "the sound settings";
  if (broke && utterances === 0) print(`\nThe microphone stopped: ${broke}`);
  else if (woke > 0) print(`\nFry hears its name (${woke} of ${utterances}). If the assistant still does not wake, restart it: \`fry hey stop\`, then \`fry hey start\`.`);
  else if (utterances > 0) print("\nFry hears you, but not its name. Speak a little slower and closer, or give it another name with `fry hey setup`: \"Hey Computer\" is understood most surely.");
  else if (levels > 0 && loudest <= -80) print(`\nThe microphone gives only silence. Choose another one in ${settings}, and check that the app that runs Fry may use the microphone.`);
  else print(`\nNo speech stood out${levels > 0 ? ` (loudest ${Math.round(loudest)} dB, the room ${Math.round(floor)} dB)` : ""}. Turn the input volume up in ${settings}, and check that it shows the microphone you speak into.`);
  return woke > 0 ? 0 : 1;
}

/** What is here and what is missing, with the command that adds it. Nothing is downloaded. */
function parts(ctx: HeyContext): number {
  const { program, model } = findWhisper(ctx.live?.voice?.stt, ctx.dataDir);
  const folder = join(ctx.dataDir, "whisper");
  const lines = [`Speech server: ${program ?? "missing"}`, `Speech model:  ${model ?? "missing"}`];
  if (!program) {
    lines.push("", "Install whisper.cpp, which turns speech into text on this computer:");
    if (process.platform === "darwin") lines.push("  brew install whisper-cpp");
    else if (process.platform === "win32") {
      // Not every release has programs for Windows, so this names one that does.
      const [zip, bin] = [join(folder, "whisper.zip"), join(folder, "bin")];
      lines.push(`  curl.exe -L --fail --retry 3 --create-dirs -o "${zip}" https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip`, `  mkdir -Force "${bin}"`, `  C:\\Windows\\System32\\tar.exe -xf "${zip}" -C "${bin}" --strip-components 1`);
    } else lines.push("  your distribution's whisper.cpp package (Ubuntu and Debian: sudo apt install whisper.cpp)");
  }
  // --fail: without it, curl keeps the server's error page as the file.
  if (!model) {
    const file = join(folder, modelName());
    const url = language() ? MODEL_URL_ALL : MODEL_URL;
    lines.push("", `Download its ${language() ? `model that knows ${language()!.name}` : "English model"} (148 MB):`);
    lines.push(process.platform === "win32" ? `  curl.exe -L --fail --retry 3 --create-dirs -o "${file}" ${url}` : `  curl -L --fail --retry 3 --create-dirs -o "${file}" ${url}`);
  }
  if (program && model) lines.push("", existsSync(infoFile(ctx.dataDir)) ? "Ready." : "Ready: `fry hey` starts it.");
  ctx.print(lines.join("\n"));
  return program && model ? 0 : 1;
}
