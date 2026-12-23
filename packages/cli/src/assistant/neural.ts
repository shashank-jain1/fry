import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { language, readWav, type Sound, type Speaker } from "@fry/live";

/**
 * A natural voice made on this computer (Phase 15 §11): Piper, kept loaded, so that a sentence
 * takes a tenth of a second and not one. The user installs it; Fry downloads nothing.
 */
export const NEURAL = "neural";
const START_MS = 60_000;

export interface NeuralVoice {
  python: string;
  voice: string;
  folder: string;
}

const folderOf = (dataDir: string) => join(dataDir, "voice");
const pythonIn = (folder: string) => (process.platform === "win32" ? join(folder, "env", "Scripts", "python.exe") : join(folder, "env", "bin", "python"));
const wanted = () => language()?.piper ?? "en_US-lessac-medium";

/** The voice in Fry's folder, one in the user's language first; undefined when it is not installed. */
export function findNeural(dataDir: string): NeuralVoice | undefined {
  const folder = folderOf(dataDir);
  const python = pythonIn(folder);
  if (!existsSync(python)) return undefined;
  const voices = readdirSync(folder).filter((f) => f.endsWith(".onnx")).map((f) => f.slice(0, -5)).sort();
  const lang = wanted().slice(0, 2);
  const voice = voices.find((v) => v === wanted()) ?? voices.find((v) => v.startsWith(lang));
  return voice ? { python, voice, folder } : undefined;
}

/** What the user runs to get it. */
export function neuralSteps(dataDir: string): string[] {
  const folder = folderOf(dataDir);
  const python = pythonIn(folder);
  const q = (s: string) => (/[\s\\]/.test(s) ? `"${s}"` : s);
  const run = process.platform === "win32" ? "& " : "";
  return [
    ...(existsSync(python) ? [] : [`${process.platform === "win32" ? "py" : "python3"} -m venv ${q(join(folder, "env"))}`, `${run}${q(python)} -m pip install "piper-tts[http]"`]),
    `${run}${q(python)} -m piper_tts.download_voices ${wanted()} --data-dir ${q(folder)}`,
  ];
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

export interface NeuralSpeaker extends Speaker {
  start(): Promise<void>;
  stop(): void;
}

/** Speaks with it; what it cannot say, the computer's own voice does. */
export function neuralSpeaker(found: NeuralVoice, fallback: Speaker, opts: { pace?: number; log?: (line: string) => void } = {}): NeuralSpeaker {
  let child: ChildProcess | undefined;
  let player: ChildProcess | undefined;
  let port = 0;
  let starting: Promise<void> | undefined;
  let broken = false;

  const boot = async () => {
    port = await freePort();
    let ended: string | undefined;
    let said = "";
    // The library was called piper before it was called piper_tts.
    const code = "import importlib.util as u, runpy, sys; m = 'piper_tts' if u.find_spec('piper_tts') else 'piper'; sys.argv[0] = m; runpy.run_module(m + '.http_server', run_name='__main__')";
    const started = spawn(found.python, ["-I", "-c", code, "-m", found.voice, "--data-dir", found.folder, "--host", "127.0.0.1", "--port", String(port)], { cwd: found.folder, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    child = started;
    started.stderr!.on("data", (b: Buffer) => (said = (said + b.toString()).slice(-1000)));
    started.on("error", (e) => (ended = e.message));
    started.on("exit", (c) => {
      ended ??= `exit ${c}: ${said.trim().split("\n").pop() ?? ""}`;
      if (child === started) {
        child = undefined;
        starting = undefined;
      }
    });
    for (const end = Date.now() + START_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 80))) {
      if (ended) throw new Error(`The natural voice did not start (${ended}).`);
      if (await fetch(`http://127.0.0.1:${port}/voices`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false)) return void (await make("Hi.").catch(() => {}));
    }
    started.kill("SIGKILL");
    throw new Error("The natural voice did not start in time.");
  };
  const make = async (text: string): Promise<Buffer> => {
    const res = await fetch(`http://127.0.0.1:${port}/synthesize`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, ...(opts.pace && opts.pace !== 1 ? { length_scale: 1 / opts.pace } : {}) }), signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`The natural voice answered ${res.status}.`);
    return Buffer.from(await res.arrayBuffer());
  };
  const start = () => (starting ??= boot());
  const wav = async (text: string): Promise<Buffer | undefined> => {
    if (broken) return undefined;
    try {
      await start();
      return await make(text);
    } catch (error) {
      broken = true;
      opts.log?.(`${error instanceof Error ? error.message : String(error)} The computer's own voice speaks instead.`);
      return undefined;
    }
  };
  return {
    start,
    stop() {
      child?.kill();
      player?.kill();
    },
    async render(text): Promise<Sound | undefined> {
      const made = await wav(text);
      return (made && readWav(made)) ?? fallback.render?.(text);
    },
    async say(text) {
      const made = await wav(text);
      if (!made) return fallback.say(text);
      const dir = mkdtempSync(join(tmpdir(), "fry-voice-"));
      const file = join(dir, "said.wav");
      writeFileSync(file, made, { mode: 0o600 });
      const [program, args] = process.platform === "darwin" ? ["/usr/bin/afplay", [file]] : process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(New-Object Media.SoundPlayer $env:FRY_SOUND).PlaySync()"]] : ["pw-play", [file]];
      await new Promise<void>((resolve) => {
        player = spawn(program as string, args as string[], { stdio: "ignore", windowsHide: true, env: { ...process.env, FRY_SOUND: file } });
        player.on("error", () => resolve());
        player.on("close", () => resolve());
      });
      rmSync(dir, { recursive: true, force: true });
    },
    cancel() {
      player?.kill();
      fallback.cancel();
    },
  };
}
