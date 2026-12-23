import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { killTree, onWindows, ownGroup } from "../windows.js";

/**
 * The user's installed Chrome, Edge or Chromium, started without a window and with an empty profile
 * of its own (Phase 13 §5). Fry talks to it over a pipe: no debugging port is opened that another
 * program could use, and the browser ends when Fry does.
 */

/** An installed browser Fry can drive, or undefined. Fry downloads none. */
export function findBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env.FRY_BROWSER) return existsSync(env.FRY_BROWSER) ? env.FRY_BROWSER : undefined;
  if (platform === "darwin") {
    const apps = ["Google Chrome.app/Contents/MacOS/Google Chrome", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Chromium.app/Contents/MacOS/Chromium", "Brave Browser.app/Contents/MacOS/Brave Browser"];
    return apps.flatMap((a) => [join("/Applications", a), join(homedir(), "Applications", a)]).find((p) => existsSync(p));
  }
  if (platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter((r): r is string => Boolean(r));
    return ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe", "Chromium\\Application\\chrome.exe"].flatMap((a) => roots.map((r) => join(r, a))).find((p) => existsSync(p));
  }
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const name of ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge-stable", "microsoft-edge", "brave-browser"]) {
    const found = dirs.map((d) => join(d, name)).find((p) => existsSync(p));
    if (found) return found;
  }
  return undefined;
}

type Json = Record<string, unknown>;
type Listener = (params: Json, session: string | undefined) => void;

const START_MS = 20_000;
const CALL_MS = 15_000;

/** What the browser needs of the environment; nothing that could hold a key. */
const KEEP_ENV = /^(PATH|HOME|USER|USERPROFILE|LOGNAME|LANG|LC_.*|TZ|TMPDIR|TMP|TEMP|SYSTEMROOT|WINDIR|LOCALAPPDATA|APPDATA|PROGRAM.*|COMSPEC|XDG_RUNTIME_DIR)$/i;

export class Browser {
  private next = 0;
  private readonly calls = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private buffer: Buffer[] = [];
  private errors = "";
  private gone: Error | undefined;

  private constructor(
    private readonly child: ChildProcess,
    private readonly profile: string,
  ) {
    const from = child.stdio[4] as Readable;
    from.on("data", (chunk: Buffer) => this.receive(chunk));
    from.on("error", () => {});
    (child.stdio[3] as Writable).on("error", () => {});
    child.stderr?.on("data", (d: Buffer) => {
      this.errors = (this.errors + d.toString("utf8")).slice(-2000);
    });
    const end = (why: string) => {
      this.gone ??= new Error(why);
      for (const c of this.calls.values()) {
        clearTimeout(c.timer);
        c.reject(this.gone);
      }
      this.calls.clear();
    };
    child.on("error", (e) => end(`the browser did not start: ${e.message}`));
    child.on("exit", () => {
      end(`the browser stopped${this.errors ? `: ${this.errors.trim().split("\n").at(-1)}` : ""}`);
      this.removeProfile(5);
    });
  }

  /** Start it with every request going through `proxy`, the machine's own addresses included. */
  static async start(file: string, proxy: string): Promise<Browser> {
    const profile = mkdtempSync(join(tmpdir(), "fry-page-"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => KEEP_ENV.test(k)));
    const child = spawn(
      file,
      [
        "--headless=new",
        "--remote-debugging-pipe",
        `--user-data-dir=${profile}`,
        `--proxy-server=${proxy}`,
        // Without this Chrome goes to localhost directly.
        "--proxy-bypass-list=<-loopback>",
        // Nothing may leave beside the proxy: no names looked up, no UDP.
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-extensions",
        "--disable-sync",
        "--disable-features=Translate,MediaRouter,OptimizationHints",
        "--metrics-recording-only",
        "--mute-audio",
        "--password-store=basic",
        "--use-mock-keychain",
        "about:blank",
      ],
      { env, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], ...ownGroup },
    );
    child.unref();
    const browser = new Browser(child, profile);
    try {
      await browser.call("Browser.getVersion", {}, undefined, START_MS);
      return browser;
    } catch (error) {
      browser.close();
      throw error;
    }
  }

  get running(): boolean {
    return this.gone === undefined;
  }

  call(method: string, params: Json = {}, session?: string, ms = CALL_MS): Promise<Json> {
    if (this.gone) return Promise.reject(this.gone);
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new Error(`the browser did not answer ${method} within ${ms / 1000} s`));
      }, ms);
      this.calls.set(id, { resolve, reject, timer });
      (this.child.stdio[3] as Writable).write(`${JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) })}\0`);
    });
  }

  on(event: string, listener: Listener): () => void {
    const set = this.listeners.get(event) ?? new Set();
    this.listeners.set(event, set.add(listener));
    return () => void set.delete(listener);
  }

  close(): void {
    this.gone ??= new Error("the browser was closed");
    killTree(this.child.pid, "SIGKILL");
    // On Windows files stay in use for a moment; the exit above tries again.
    if (!onWindows) this.removeProfile(1);
  }

  private removeProfile(tries: number): void {
    try {
      rmSync(this.profile, { recursive: true, force: true, maxRetries: tries, retryDelay: 200 });
    } catch {
      // An empty profile left in the temp folder harms nobody.
    }
  }

  private receive(chunk: Buffer): void {
    let from = 0;
    for (let at = chunk.indexOf(0); at !== -1; at = chunk.indexOf(0, from)) {
      const text = Buffer.concat([...this.buffer, chunk.subarray(from, at)]).toString("utf8");
      this.buffer = [];
      from = at + 1;
      this.message(text);
    }
    if (from < chunk.length) this.buffer.push(chunk.subarray(from));
  }

  private message(text: string): void {
    let m: Json;
    try {
      m = JSON.parse(text) as Json;
    } catch {
      return;
    }
    if (typeof m.id === "number") {
      const call = this.calls.get(m.id);
      if (!call) return;
      this.calls.delete(m.id);
      clearTimeout(call.timer);
      const error = m.error as { message?: string } | undefined;
      if (error) call.reject(new Error(error.message ?? "the browser refused"));
      else call.resolve((m.result ?? {}) as Json);
      return;
    }
    for (const l of this.listeners.get(String(m.method)) ?? []) l((m.params ?? {}) as Json, m.sessionId as string | undefined);
  }
}
