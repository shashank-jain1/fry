import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Session } from "@fry/core";
import { commandTranscriber, type HelperApi, type LiveConfig, liveMissing, type Speaker, startHelper, systemSpeaker, type Transcriber } from "@fry/live";
import { Assistant, type AssistantConfig, type AssistantState } from "./assistant.js";
import { type SystemControl, systemControl } from "./system.js";
import { findWhisper, staysLocal, type WhisperServer, whisperServer } from "./whisper.js";

/** `fry hey` (Phase 10): run the assistant, or reach the one that is running. */

export const HEY_USAGE = `fry hey                 Run the assistant in this terminal: say "Hey Fry", or press the hotkey
fry hey start           The same, in the background
fry hey "<request>"     Ask the running assistant, as if you had said it
fry hey talk            Listen now, without the name
fry hey status          Whether it is running, and what it hears with
fry hey stop            Stop it
fry hey setup           What voice needs on this computer, and how to get it`;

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

/** What it hears with: the loaded server when there is one, else what live.voice.stt says. */
export function ears(live: LiveConfig | undefined, dataDir: string, fallback: () => Transcriber): { transcriber: Transcriber; server?: WhisperServer; standby: boolean } {
  const stt = live?.voice?.stt;
  // A server the user runs themself is used as it is.
  if (!stt?.baseUrl && (!stt || stt.command)) {
    const { program, model } = findWhisper(stt, dataDir);
    if (program && model) {
      const server = whisperServer({ program, model, ...(stt?.language ? { language: stt.language } : {}) });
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
  openSession(cwd: string): Promise<{ session: Session; dispose(): Promise<void> }>;
  jobsToday?(): string[];
  /** Options for the background process, such as --profile. */
  argv?: string[];
  /** For tests. */
  helper?: HelperApi;
  speaker?: Speaker;
  system?: SystemControl;
  until?: Promise<void>;
}

export async function heyCommand(args: readonly string[], ctx: HeyContext): Promise<number> {
  const { print } = ctx;
  const [sub, ...rest] = args;
  const running = runningHey(ctx.dataDir);
  if (rest.length === 0 && sub === "help") {
    print(HEY_USAGE);
    return 0;
  }
  if (rest.length === 0 && sub === "setup") return setup(ctx);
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
  return run(ctx);
}

const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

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
  // The model loads while the rest starts.
  const loaded = heard.server?.start();
  loaded?.catch(() => {});
  const helper = ctx.helper ?? (await startHelper({ onBuild: () => print("Building Fry's driver for this computer (once)…") }));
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
      speaker: ctx.speaker ?? systemSpeaker(helper),
      system: ctx.system ?? systemControl(),
      standby: heard.standby,
      openSession: () => ctx.openSession(work),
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
    const info: HeyInfo = { pid: process.pid, port: (door.address() as AddressInfo).port, token, startedAt: Date.now(), hears: heard.transcriber.name, standby: heard.standby, names: me.names };
    writeFileSync(infoFile(ctx.dataDir), JSON.stringify(info), { mode: 0o600 });
    print(
      heard.standby
        ? `Say "Hey ${title(me.names[0]!)}". Listening with ${heard.transcriber.name}: nothing heard while it waits for its name leaves this computer. Ctrl+C stops it.`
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
    heard.server?.stop();
  }
}

/** What is here and what is missing, with the command that adds it. Nothing is downloaded. */
function setup(ctx: HeyContext): number {
  const { program, model } = findWhisper(ctx.live?.voice?.stt, ctx.dataDir);
  const folder = join(ctx.dataDir, "whisper");
  const lines = [`Speech server: ${program ?? "missing"}`, `Speech model:  ${model ?? "missing"}`];
  if (!program) {
    lines.push("", "Install whisper.cpp, which turns speech into text on this computer:");
    if (process.platform === "darwin") lines.push("  brew install whisper-cpp");
    else if (process.platform === "win32") {
      // Not every release has programs for Windows, so this names one that does.
      const [zip, bin] = [join(folder, "whisper.zip"), join(folder, "bin")];
      lines.push(`  curl.exe -L --create-dirs -o "${zip}" https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip`, `  mkdir -Force "${bin}"`, `  C:\\Windows\\System32\\tar.exe -xf "${zip}" -C "${bin}" --strip-components 1`);
    } else lines.push("  your distribution's whisper.cpp package (Ubuntu and Debian: sudo apt install whisper.cpp)");
  }
  if (!model) {
    const file = join(folder, "ggml-base.en.bin");
    lines.push("", "Download its English model (148 MB; ggml-base.bin knows other languages):");
    lines.push(process.platform === "win32" ? `  curl.exe -L --create-dirs -o "${file}" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin` : `  curl -L --create-dirs -o "${file}" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin`);
  }
  if (program && model) lines.push("", existsSync(infoFile(ctx.dataDir)) ? "Ready." : "Ready: `fry hey` starts it.");
  ctx.print(lines.join("\n"));
  return program && model ? 0 : 1;
}
