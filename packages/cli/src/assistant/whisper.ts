import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { basename, delimiter, join } from "node:path";
import { cleanTranscript, type SttConfig, type Transcriber } from "@fry/live";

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

/** The whisper server and model on this computer: from live.voice.stt's command, or Fry's own folder. */
export function findWhisper(stt: SttConfig | undefined, dataDir: string, env: NodeJS.ProcessEnv = process.env): { program?: string; model?: string } {
  const folder = join(dataDir, "whisper");
  const own = join(folder, "bin", process.platform === "win32" ? "whisper-server.exe" : "whisper-server");
  const program = existsSync(own) ? own : onPath("whisper-server", env);
  const command = stt?.command ?? [];
  const at = command.findIndex((a) => a === "-m" || a === "--model");
  const named = /whisper/i.test(basename(command[0] ?? "")) && at > 0 ? command[at + 1] : undefined;
  const mine = existsSync(folder) ? readdirSync(folder).filter((f) => /^ggml-.*\.bin$/.test(f)).sort()[0] : undefined;
  const model = named && existsSync(named) ? named : mine ? join(folder, mine) : undefined;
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

/** Seconds of audio in a 16 kHz mono 16-bit WAV. */
const seconds = (wav: Buffer) => Math.max(0, wav.length - 44) / 32_000;

export function whisperServer(opts: { program: string; model: string; threads?: number; language?: string }): WhisperServer {
  let child: ChildProcess | undefined;
  let port = 0;
  let starting: Promise<void> | undefined;

  const boot = async () => {
    port = await freePort();
    const args = ["-m", opts.model, "--host", "127.0.0.1", "--port", String(port), "-t", String(opts.threads ?? 8), "-nt", ...(opts.language ? ["-l", opts.language] : [])];
    let said = "";
    const started = spawn(opts.program, args, { stdio: ["ignore", "ignore", "pipe"] });
    child = started;
    let ended: string | undefined;
    started.stderr!.on("data", (b: Buffer) => (said = (said + b.toString()).slice(-2000)));
    started.on("error", (e) => (ended = e.message));
    started.on("exit", (code) => {
      ended ??= `exit ${code}: ${said.trim().split("\n").pop() ?? ""}`;
      if (child === started) child = undefined;
    });
    const end = Date.now() + 30_000;
    while (Date.now() < end) {
      if (ended) throw new Error(`The speech server did not start (${ended}).`);
      try {
        await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    started.kill();
    throw new Error("The speech server did not start in time.");
  };
  const start = () => (starting ??= boot().catch((e: unknown) => {
    starting = undefined;
    throw e;
  }));

  return {
    name: `whisper-server (${basename(opts.model)}, on this computer)`,
    start,
    stop() {
      child?.kill();
      child = undefined;
      starting = undefined;
    },
    async transcribe(wav, signal) {
      if (!child) starting = undefined;
      await start();
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
      form.append("response_format", "json");
      form.append("temperature", "0");
      // The part of whisper's 30-second window to work on: an utterance is short, and this is most of the time.
      form.append("audio_ctx", String(Math.min(1500, Math.max(512, Math.ceil((seconds(wav) + 2) * 50)))));
      const timeout = AbortSignal.timeout(30_000);
      const res = await fetch(`http://127.0.0.1:${port}/inference`, { method: "POST", body: form, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!res.ok) throw new Error(`Speech to text failed: ${res.status}`);
      const body = (await res.json()) as { text?: unknown };
      return typeof body.text === "string" ? cleanTranscript(body.text) : "";
    },
  };
}
