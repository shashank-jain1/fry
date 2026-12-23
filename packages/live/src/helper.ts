import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { macHelper } from "./macos.js";
import { windowsHelper } from "./windows.js";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { RawTree } from "./tree.js";

/** The helper's answers (Phase 8 §8). */
export interface HelperApi {
  /** `shell` is the overlay extension's version, when it is running (§14.2). */
  hello(): Promise<{ version: number; backend: "portal" | "mutter" | "macos" | "windows"; apps: number; shell?: string; platform?: "macos" | "windows"; permissions?: MacPermissions }>;
  /** macOS: what the user has allowed; `prompt` opens the system's own request (Phase 9 §5). */
  permissions?(opts?: { prompt?: boolean; screen?: boolean }): Promise<MacPermissions>;
  /** macOS: bring a running app forward. */
  activate?(app: string): Promise<{ ok: boolean }>;
  apps(): Promise<AppInfo[]>;
  tree(app: string, maxNodes?: number): Promise<RawTree>;
  act(req: ActRequest): Promise<{ ok: boolean; via?: string; changed?: boolean; text?: string; name?: string; value?: number }>;
  /** A combination (`repeat` taps its last key that many times with the rest held), or text. */
  /** `app` must be in front first (macOS; the Linux helper cannot see to it). */
  keys(req: ({ combo: string; repeat?: number } | { text: string }) & { app?: string }): Promise<{ ok: boolean }>;
  /** `onScreen`: counted from the screen's corner, not from the last picture's. `drag`: hold the button and move to `toX`, `toY`. */
  pointer(req: { x: number; y: number; button?: "left" | "right" | "middle"; double?: boolean; scroll?: number; app?: string; onScreen?: boolean; hover?: boolean; drag?: boolean; toX?: number; toY?: number }): Promise<{ ok: boolean }>;
  settle(app: string, quietMs?: number, maxMs?: number): Promise<{ settled: boolean; events: number; ms: number }>;
  /**
   * `paint`: screen rectangles painted out (blacked-out windows); `grid`: a labelled grid every
   * 100 px. macOS also takes `hidePids`, apps left out of the image, and `app`, whose screen it is.
   */
  frame(maxWidth?: number, opts?: { paint?: number[][]; grid?: boolean; keepOverlay?: boolean; hidePids?: number[]; app?: string }): Promise<{ png: string; width: number; height: number; screenWidth: number; screenHeight: number; grid?: number }>;
  /** Where an element is, relative to its window. */
  /**
   * `window` is the size of the element's top-level window as the app reports it. macOS knows
   * where things are on the screen too: `screen` is the element, `windowScreen` its window.
   */
  bounds(req: Omit<ActRequest, "action">): Promise<{ bounds: Rect | null; window?: [number, number]; screen?: Rect; windowScreen?: Rect }>;
  /** Calls the overlay extension (§14.2). */
  shell(method: "Windows"): Promise<{ windows: ShellWindow[] }>;
  shell(method: "Version" | "Activate" | "Show" | "Status" | "Ask" | "Answered" | "Hide" | "Clear" | "Orb" | "Record" | "Marks" | "State", args?: unknown[]): Promise<{ result: unknown }>;
  /** Whether takeover can be noticed on this desktop. */
  takeover(): Promise<{ available: boolean }>;
  /** Start listening (§14.3): the default microphone, or `file:<wav>` played in real time. */
  listen(opts: ListenOptions): Promise<{ ok: boolean; microphone?: string }>;
  unlisten(): Promise<{ ok: boolean }>;
  /** Cut no utterances while Fry speaks. Turned off with `keepMs`, one begins that far back: the user spoke over Fry. */
  mute(on: boolean, keepMs?: number): Promise<{ ok: boolean }>;
  /** Send the microphone's sound as "sound" events, also while muted; from the start of an utterance that is going on, or `backMs` back. */
  stream?(on: boolean, backMs?: number): Promise<{ ok: boolean }>;
  /** Play 16-bit mono sound after what is already playing. "played" comes when there is nothing left. */
  play?(pcm: string, rate: number): Promise<{ ok: boolean }>;
  /** Windows: read text aloud; answers when it has been said or was hushed. */
  say?(text: string, how?: { voice?: string; rate?: number }): Promise<{ ok: boolean }>;
  /** Windows: the same as sound, without playing it. */
  synth?(text: string, how?: { voice?: string; rate?: number }): Promise<{ pcm: string; rate: number }>;
  /** Stop playing and reading aloud. */
  hush?(): Promise<{ ok: boolean }>;
  openApp(name: string): Promise<{ ok: boolean; desktopId: string; name: string }>;
  startInput(restoreToken?: string): Promise<{ restoreToken?: string }>;
  locked(): Promise<{ locked: boolean; unknown?: boolean }>;
  watch(on: boolean): Promise<{ ok: boolean }>;
  stop(): Promise<void>;
  /** Events: "user-input", "input-ended", "screen-locked", "exit". */
  /** Report what the user presses, while they show Fry how something is done. `keys`: shortcuts are seen here, too. */
  record?(on: boolean): Promise<{ ok: boolean; keys: boolean }>;
  onEvent(listener: (event: HelperEvent) => void): () => void;
}

export type Rect = [number, number, number, number];

export interface MacPermissions {
  accessibility: boolean;
  /** Screen Recording: needed only for images. */
  screen: boolean;
  /** The app macOS gives these to: the terminal or editor Fry runs in. */
  host?: string;
}

export interface ShellWindow {
  id: number;
  title: string;
  pid: number;
  app: string;
  wmClass: string;
  frame: [number, number, number, number];
  buffer: [number, number, number, number];
  focused: boolean;
  minimized: boolean;
}

export interface ListenOptions {
  source?: string;
  endSilenceMs?: number;
  preRollMs?: number;
  minMs?: number;
  /** Also send the first this many ms of each utterance as soon as they are in (Phase 10 §4). */
  partialMs?: number;
  likelihood?: "very-low" | "low" | "moderate" | "high";
  /** Say how loud it is this often, in ms, where the driver can (macOS). */
  levelMs?: number;
}

export interface AppInfo {
  name: string;
  pid: number;
  /** The bundle id (macOS). */
  id?: string;
  /** `minimized` and `frame` (on the screen) are known on macOS. */
  windows: { title: string; role: string; active: boolean; minimized?: boolean; frame?: Rect }[];
}

export interface ActRequest {
  app: string;
  path: number[];
  role?: string;
  name?: string;
  action: "click" | "set" | "focus" | "toggle" | "select" | "scroll" | "read";
  text?: string;
  on?: boolean;
}

export type HelperEvent =
  | { event: "user-input"; idleMs: number }
  | { event: "input-ended" }
  /** While recording: what the user pressed, from the element outwards. A password field has no name. */
  | { event: "user-click"; app: string; window: string; button: "left" | "right" | "middle"; x: number; y: number; chain: { role: string; name: string; path?: number[]; password?: boolean }[]; problem?: string }
  /** While recording: a shortcut, or a key that does something. What is typed is never reported. */
  | { event: "user-key"; keys: string }
  | { event: "screen-locked" }
  | { event: "exit"; code: number | null; stderr: string }
  | { event: "shell-command"; command: string }
  | { event: "shell-answer"; id: string; decision: "allow" | "deny" }
  | { event: "speech-start" }
  | { event: "speech-end"; ms: number; wav: string }
  /** The start of an utterance that is still going on, when `partialMs` was asked for. */
  | { event: "speech-partial"; ms: number; wav: string }
  | { event: "speech-dropped"; ms: number }
  /** A piece of the microphone's sound, after `stream`: 16 kHz, 16-bit, mono. */
  | { event: "sound"; pcm: string }
  /** Everything given to `play` has been played. */
  | { event: "played" }
  /** The loudest moment since the last one, and the room's own noise, in dB. */
  | { event: "level"; db: number; floor: number }
  | { event: "listen-ended"; error?: string };

/** A failure the helper reported in words. */
export class HelperError extends Error {
  override name = "HelperError";
}

/** Where the helper script is: beside the built package, or in the source tree. */
export function helperPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "../helper/fry_live_helper.py"), join(here, "../../helper/fry_live_helper.py")]) if (existsSync(candidate)) return candidate;
  throw new Error("Fry Live's helper script is missing from this install.");
}

/** Where the overlay extension's folder is (§14.2). */
export function overlayExtensionPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "../shell-extension/fry-live@fry.dev"), join(here, "../../shell-extension/fry-live@fry.dev")]) if (existsSync(candidate)) return candidate;
  throw new Error("Fry Live's overlay extension is missing from this install.");
}

/** Start the helper as a child process speaking JSON lines. */
export async function startHelper(opts: { env?: NodeJS.ProcessEnv; python?: string; onBuild?: () => void } = {}): Promise<HelperApi> {
  if (process.platform === "win32") {
    const program = await windowsHelper({ env: opts.env ?? process.env, ...(opts.onBuild ? { onBuild: opts.onBuild } : {}) });
    return connectHelper(spawn(program, [], { env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
  }
  if (process.platform === "darwin") {
    const binary = await macHelper({ env: opts.env ?? process.env, ...(opts.onBuild ? { onBuild: opts.onBuild } : {}) });
    return connectHelper(spawn(binary, [], { env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] }));
  }
  const child = spawn(opts.python ?? "python3", ["-I", helperPath()], { env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
  return connectHelper(child);
}

export function connectHelper(child: ChildProcess): Promise<HelperApi> {
  let seq = 0;
  let stderr = "";
  let exited = false;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  const listeners = new Set<(e: HelperEvent) => void>();
  const emit = (e: HelperEvent) => {
    for (const l of listeners) l(e);
  };
  child.stderr!.on("data", (b: Buffer) => {
    stderr = (stderr + b.toString()).slice(-8000);
  });
  let ready: (() => void) | undefined;
  let failed: ((e: Error) => void) | undefined;
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", (line) => {
    let msg: { id?: number; result?: unknown; error?: string; event?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.event === "ready") return ready?.();
    if (typeof msg.id === "number") {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error !== undefined) p.reject(new HelperError(msg.error || "The app did not accept that. Take another way: click it, or use a key."));
      else p.resolve(msg.result);
      return;
    }
    if (msg.event) emit(msg as HelperEvent);
  });
  child.on("exit", (code) => {
    exited = true;
    const why = stderr.trim().split("\n").slice(-3).join("\n");
    failed?.(new Error(`Fry Live's helper stopped${code !== null ? ` (exit ${code})` : ""}.${why ? `\n${why}` : ""}`));
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new HelperError(`Fry Live's helper stopped.${why ? ` ${why}` : ""}`));
    }
    pending.clear();
    emit({ event: "exit", code, stderr });
  });
  child.on("error", (error) => failed?.(new Error(`Could not start Fry Live's helper: ${error.message}`)));

  const call = <T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> => {
    if (exited) return Promise.reject(new HelperError("Fry Live's helper is not running."));
    const id = ++seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new HelperError(`The helper did not answer ${method} in time.`));
      }, timeoutMs);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  };

  const api: HelperApi = {
    hello: () => call("hello"),
    permissions: (opts = {}) => call("permissions", { ...opts }),
    activate: (app) => call("activate", { app }),
    apps: () => call("apps"),
    tree: (app, maxNodes) => call("tree", { app, ...(maxNodes ? { maxNodes } : {}) }, 20_000),
    bounds: (req) => call("bounds", { ...req }),
    shell: ((method: string, args: unknown[] = []) => call("shell", { method, args })) as HelperApi["shell"],
    takeover: () => call("takeover"),
    listen: (opts) => call("listen", { ...opts }),
    unlisten: () => call("unlisten"),
    mute: (on, keepMs) => call("mute", { on, ...(keepMs ? { keepMs } : {}) }),
    stream: (on, backMs) => call("stream", { on, ...(backMs ? { backMs } : {}) }),
    play: (pcm, rate) => call("play", { pcm, rate }),
    say: (text, how = {}) => call("say", { text, ...how }, 120_000),
    synth: (text, how = {}) => call("synth", { text, ...how }, 30_000),
    hush: () => call("hush"),
    act: (req) => call("act", { ...req }),
    keys: (req) => call("keys", { ...req }),
    pointer: (req) => call("pointer", { ...req }),
    settle: (app, quietMs = 120, maxMs = 1500) => call("settle", { app, quietMs, maxMs }, maxMs + 5000),
    frame: (maxWidth = 1280, opts = {}) => call("frame", { maxWidth, ...opts }, 15_000),
    openApp: (name) => call("open_app", { name }),
    // The desktop's dialog waits for the user.
    startInput: (restoreToken) => call("start_input", restoreToken ? { restoreToken } : {}, 180_000),
    locked: () => call("locked"),
    watch: (on) => call("watch", { on }),
    record: (on) => call("record", { on }),
    async stop() {
      if (exited) return;
      await call("stop", {}, 3000).catch(() => {});
      child.stdin!.end();
      await new Promise<void>((resolve) => {
        if (exited) return resolve();
        const t = setTimeout(() => {
          child.kill();
          resolve();
        }, 2000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return started.then(() => api);
}
