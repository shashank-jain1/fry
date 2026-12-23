import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism } from "node:os";
import { basename, delimiter, join } from "node:path";
import { cleanTranscript, language, type SttConfig, type Transcriber } from "@fry/live";

/**
 * Local speech to text with the model kept loaded (Phase 10 §4): whisper.cpp's server, on a
 * free port of this computer only. About 0.2 s an utterance, where starting whisper-cli each
 * time takes over a second.
 */

export interface WhisperServer extends Transcriber {
  start(): Promise<void>;
  stop(): void;
}

export function onPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const names = process.platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const path = join(dir, n);
      try {
        accessSync(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        return path;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** These know no other language, and English better. */
const ENGLISH_ONLY = /\.en(?:[.-]|$)/;

/** Whether the file begins as whisper's models do. A download that failed can leave a web page under that name. */
function isModel(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(4);
    return readSync(fd, head, 0, 4, 0) === 4 && head.toString("latin1") === "lmgg";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The whisper server and model on this computer: from live.voice.stt's command, or Fry's own folder. */
export function findWhisper(stt: SttConfig | undefined, dataDir: string, env: NodeJS.ProcessEnv = process.env): { program?: string; model?: string } {
  const folder = join(dataDir, "whisper");
  const own = join(folder, "bin", process.platform === "win32" ? "whisper-server.exe" : "whisper-server");
  const program = existsSync(own) ? own : onPath("whisper-server", env);
  const command = stt?.command ?? [];
  const at = command.findIndex((a) => a === "-m" || a === "--model");
  const named = /whisper/i.test(basename(command[0] ?? "")) && at > 0 ? command[at + 1] : undefined;
  const mine = existsSync(folder) ? readdirSync(folder).filter((f) => /^ggml-.*\.bin$/.test(f) && !(language() && ENGLISH_ONLY.test(f)) && isModel(join(folder, f))).sort((a, b) => Number(ENGLISH_ONLY.test(b)) - Number(ENGLISH_ONLY.test(a)) || a.localeCompare(b))[0] : undefined;
  const model = named && existsSync(named) && !(language() && ENGLISH_ONLY.test(named)) ? named : mine ? join(folder, mine) : undefined;
  return { ...(program ? { program } : {}), ...(model ? { model } : {}) };
}

/** Whether speech to text with this setting stays on this computer: what standby needs. */
export function staysLocal(stt: SttConfig | undefined): boolean {
  if (stt?.backend === "command" || (!stt?.backend && stt?.command?.length)) return true;
  if (!stt?.baseUrl) return false;
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(stt.baseUrl).hostname);
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

/**
 * How many threads whisper gets. It waits for all of them at each step by spinning, so more threads
 * than cores makes it many times slower, and half the logical ones are often not cores at all.
 */
export function whisperThreads(cores = availableParallelism()): number {
  return cores <= 4 ? Math.max(1, cores - 1) : Math.min(8, Math.ceil(cores / 2));
}

/** Seconds of audio in a 16 kHz mono 16-bit WAV. */
const seconds = (wav: Buffer) => Math.max(0, wav.length - 44) / 32_000;

/** One second of nothing, as a WAV. */
function silence(): Buffer {
  const wav = Buffer.alloc(44 + 32_000);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  [16, 0x00010001, 16_000, 32_000, 0x00100002].forEach((v, i) => wav.writeUInt32LE(v, 16 + i * 4));
  wav.write("data", 36);
  wav.writeUInt32LE(32_000, 40);
  return wav;
}

/** Why the server ended, from what it printed: its last line only says that it did, the reason is above it. */
function whyEnded(code: number | null, said: string, model: string): string {
  const lines = said.trim().split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines.at(-1) ?? "";
  const reason = lines.find((l) => /invalid|error|fail/i.test(l)) ?? last;
  const broken = /bad magic|not all tensors loaded/i.test(said) ? `. The speech model ${model} is damaged or was not downloaded whole: delete it, then run \`fry hey setup\`` : "";
  return `exit ${code}: ${reason === last ? last : `${reason}; ${last}`}${broken}`;
}

/**
 * A connection for each request. The server closes one that was idle for 5 s, and when Fry is busy
 * just then it does not see that: the next words went out on the closed connection and were lost.
 */
const ONCE = { connection: "close" };

/** How long the speech server may take to load its model, before it is started again without the GPU. */
const START_MS = 60_000;

export function whisperServer(opts: { program: string; model: string; threads?: number; language?: string; startMs?: number }): WhisperServer {
  let child: ChildProcess | undefined;
  let port = 0;
  let starting: Promise<void> | undefined;

  const boot = async (gpu = true): Promise<void> => {
    port = await freePort();
    const args = ["-m", opts.model, "--host", "127.0.0.1", "--port", String(port), "-t", String(opts.threads ?? whisperThreads()), "-nt", ...(opts.language ? ["-l", opts.language] : []), ...(gpu ? [] : ["-ng"])];
    let said = "";
    const started = spawn(opts.program, args, { stdio: ["ignore", "ignore", "pipe"] });
    child = started;
    let ended: string | undefined;
    started.stderr!.on("data", (b: Buffer) => (said = (said + b.toString()).slice(-2000)));
    started.on("error", (e) => (ended = e.message));
    started.on("exit", () => {
      if (child === started) child = undefined;
    });
    // Not at "exit": what it printed last may still be on its way then.
    started.on("close", (code) => (ended ??= whyEnded(code, said, opts.model)));
    const end = Date.now() + (opts.startMs ?? START_MS);
    while (Date.now() < end) {
      if (ended) throw new Error(`The speech server did not start (${ended}).`);
      try {
        await fetch(`http://127.0.0.1:${port}/`, { headers: ONCE, signal: AbortSignal.timeout(500) });
      } catch {
        await new Promise((r) => setTimeout(r, 60));
        continue;
      }
      // The first time takes longer (on a Mac the GPU's programs are built): better now than on the first words.
      await infer(silence(), AbortSignal.timeout(20_000)).catch(() => {});
      return;
    }
    if (child === started) child = undefined;
    started.kill("SIGKILL");
    // Setting up the GPU can hang, on a Mac above all; the processor alone is slower but does not.
    if (gpu) return boot(false);
    const last = said.trim().split("\n").pop();
    throw new Error(`The speech server did not start in time${last ? ` (its last words: ${last})` : ""}.`);
  };
  const infer = async (wav: Buffer, signal: AbortSignal, hint?: string): Promise<string> => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
    form.append("response_format", "json");
    form.append("temperature", "0");
    if (hint) form.append("prompt", hint);
    // The part of whisper's 30-second window to work on: an utterance is short, and this is most of the time.
    form.append("audio_ctx", String(Math.min(1500, Math.max(512, Math.ceil((seconds(wav) + 2) * 50)))));
    const res = await fetch(`http://127.0.0.1:${port}/inference`, { method: "POST", headers: ONCE, body: form, signal });
    if (!res.ok) throw new Error(`Speech to text failed: ${res.status}`);
    const body = (await res.json()) as { text?: unknown };
    return typeof body.text === "string" ? cleanTranscript(body.text) : "";
  };
  const start = () => (starting ??= boot().catch((e: unknown) => {
    starting = undefined;
    throw e;
  }));

  return {
    name: `whisper-server (${basename(opts.model)}, on this computer)`,
    hints: true,
    start,
    stop() {
      child?.kill();
      child = undefined;
      starting = undefined;
    },
    async transcribe(wav, signal, hint) {
      if (!child) starting = undefined;
      await start();
      const timeout = AbortSignal.timeout(30_000);
      return infer(wav, signal ? AbortSignal.any([signal, timeout]) : timeout, hint);
    },
  };
}
