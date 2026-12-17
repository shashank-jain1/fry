import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { RawTree } from "./tree.js";

/** The helper's answers (Phase 8 §8). */
export interface HelperApi {
  hello(): Promise<{ version: number; backend: "portal" | "mutter"; apps: number }>;
  apps(): Promise<AppInfo[]>;
  tree(app: string, maxNodes?: number): Promise<RawTree>;
  act(req: ActRequest): Promise<{ ok: boolean; via?: string; changed?: boolean; text?: string; name?: string; value?: number }>;
  /** A combination (`repeat` taps its last key that many times with the rest held), or text. */
  keys(req: { combo: string; repeat?: number } | { text: string }): Promise<{ ok: boolean }>;
  pointer(req: { x: number; y: number; button?: "left" | "right" | "middle"; double?: boolean; scroll?: number }): Promise<{ ok: boolean }>;
  settle(app: string, quietMs?: number, maxMs?: number): Promise<{ settled: boolean; events: number; ms: number }>;
  frame(maxWidth?: number): Promise<{ png: string; width: number; height: number; screenWidth: number; screenHeight: number }>;
  openApp(name: string): Promise<{ ok: boolean; desktopId: string; name: string }>;
  startInput(restoreToken?: string): Promise<{ restoreToken?: string }>;
  locked(): Promise<{ locked: boolean; unknown?: boolean }>;
  watch(on: boolean): Promise<{ ok: boolean }>;
  stop(): Promise<void>;
  /** Events: "user-input", "input-ended", "screen-locked", "exit". */
  onEvent(listener: (event: HelperEvent) => void): () => void;
}

export interface AppInfo {
  name: string;
  pid: number;
  windows: { title: string; role: string; active: boolean }[];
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

export type HelperEvent = { event: "user-input"; idleMs: number } | { event: "input-ended" } | { event: "screen-locked" } | { event: "exit"; code: number | null; stderr: string };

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

/** Start the helper as a child process speaking JSON lines. */
export function startHelper(opts: { env?: NodeJS.ProcessEnv; python?: string } = {}): Promise<HelperApi> {
  const child = spawn(opts.python ?? "python3", ["-I", helperPath()], { env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
  return connectHelper(child);
}

function connectHelper(child: ChildProcess): Promise<HelperApi> {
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
      if (msg.error !== undefined) p.reject(new HelperError(msg.error));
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
    apps: () => call("apps"),
    tree: (app, maxNodes) => call("tree", { app, ...(maxNodes ? { maxNodes } : {}) }),
    act: (req) => call("act", { ...req }),
    keys: (req) => call("keys", { ...req }),
    pointer: (req) => call("pointer", { ...req }),
    settle: (app, quietMs = 120, maxMs = 1500) => call("settle", { app, quietMs, maxMs }, maxMs + 5000),
    frame: (maxWidth = 1280) => call("frame", { maxWidth }, 15_000),
    openApp: (name) => call("open_app", { name }),
    // The desktop's dialog waits for the user.
    startInput: (restoreToken) => call("start_input", restoreToken ? { restoreToken } : {}, 180_000),
    locked: () => call("locked"),
    watch: (on) => call("watch", { on }),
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
