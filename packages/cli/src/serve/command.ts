import { isHere, isOffline } from "../offline.js";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentSpec, type Delivery, type EventLog, JobStore, MemoryStore, type ModelProvider, type Session } from "@fry/core";
import type { GatewayControl } from "@fry/tui";
import { delegateLauncher } from "../delegate.js";
import type { WorkerHost } from "../worker.js";
import { workflowLauncher } from "../workflows.js";
import type { GuiHost } from "./host.js";
import { GuiServer } from "./server.js";

/** `fry serve` and `fry gui` (Phase 7 §2.1, §10). */

export interface ServeInfo {
  pid: number;
  url: string;
  host: string;
  port: number;
  startedAt: number;
}

export function serveFile(dataDir: string): string {
  return join(dataDir, "serve.json");
}

/** The running server's link, if its process is still there. */
export function runningServe(dataDir: string): ServeInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(serveFile(dataDir), "utf8")) as ServeInfo;
    if (typeof info.pid !== "number" || typeof info.url !== "string") return undefined;
    process.kill(info.pid, 0);
    return info;
  } catch {
    return undefined;
  }
}

/** Where the web client's files are: the @fry/web package, or next to this file in a release. */
export function webRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundled = resolve(here, "..", "web");
  if (existsSync(join(bundled, "index.html"))) return bundled;
  try {
    return join(dirname(createRequire(import.meta.url).resolve("@fry/web/package.json")), "public");
  } catch {
    return resolve(here, "..", "..", "..", "web", "public");
  }
}

export interface ServeHostOptions {
  worker: WorkerHost;
  log: EventLog;
  provider: ModelProvider;
  version: string;
  dataDir: string;
  configDir: string;
  checks?: string[];
  agents?(): AgentSpec[];
  agentsReport?(): string;
  offlineReport?(session: Session): string;
  agentModels?(agentId: string, cwd: string): Promise<{ id: string; name?: string; description?: string }[]>;
  doctor?(): Promise<string>;
  gateway?: GatewayControl;
  theme?: string;
  saveTheme?(name: string): void;
  saveKey?(provider: string, key: string): string;
  onModelChange?(ref: string): void;
  /** Who gets the results of jobs scheduled from the GUI. */
  ownerChat?(): Delivery | undefined;
  /** Fry Live for /live and /voice in the GUI. */
  live?: GuiHost["live"];
  gatewayRunning?(): boolean;
  routineProblem?(name: string, values: Record<string, string>): string | undefined;
}

/** The GUI's sessions come from the worker host, as `fry acp` and the gateway's do. */
export function createServeHost(opts: ServeHostOptions): GuiHost {
  return {
    kind: "serve",
    version: opts.version,
    defaultCwd: opts.worker.defaultCwd,
    log: opts.log,
    provider: opts.provider,
    async open(request) {
      const opened = await opts.worker.open({
        cwd: request.cwd,
        ...(request.model ? { model: request.model } : {}),
        ...(request.mode ? { mode: request.mode } : {}),
        ...(request.resumeId ? { resumeId: request.resumeId } : {}),
        questions: true,
        helpers: true,
        services: {
          jobs: {
            store: new JobStore(opts.dataDir),
            ...(opts.routineProblem ? { routineProblem: opts.routineProblem } : {}),
            defaults: { deliver: opts.ownerChat?.() ?? "local", cwd: request.cwd, createdBy: "gui" },
            running: opts.gatewayRunning?.() ?? false,
          },
        },
      });
      return {
        session: opened.session,
        cwd: opened.cwd,
        commands: opened.extensions.commands,
        skills: opened.extensions.skills,
        extensionsReport: () => opened.extensions.report(),
        workflows: workflowLauncher(opened.workflow),
        delegate: delegateLauncher(opened.workflow, { dataDir: opts.dataDir, ...(opts.checks ? { checks: opts.checks } : {}) }),
        workflowContext: opened.workflow,
        memory: new MemoryStore({ configDir: opts.configDir, dataDir: opts.dataDir, cwd: opened.cwd }),
        dispose: () => opened.dispose(),
      };
    },
    ...(opts.agents ? { agents: opts.agents } : {}),
    ...(opts.agentsReport ? { agentsReport: opts.agentsReport } : {}),
    ...(opts.agentModels ? { agentModels: opts.agentModels } : {}),
    dataDir: opts.dataDir,
    ...(opts.doctor ? { doctor: opts.doctor } : {}),
    ...(opts.offlineReport ? { offlineReport: opts.offlineReport } : {}),
    ...(opts.gateway ? { gateway: opts.gateway } : {}),
    ...(opts.theme ? { theme: opts.theme } : {}),
    ...(opts.saveTheme ? { saveTheme: opts.saveTheme } : {}),
    ...(opts.saveKey ? { saveKey: opts.saveKey } : {}),
    ...(opts.onModelChange ? { onModelChange: opts.onModelChange } : {}),
    memory: (cwd) => new MemoryStore({ configDir: opts.configDir, dataDir: opts.dataDir, cwd }),
    ...(opts.live ? { live: opts.live } : {}),
  };
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * Run the server until Ctrl+C or `fry serve stop`. Writes serve.json (mode 0600) so `fry gui`
 * can open more windows, and deletes it on the way out.
 */
export async function runServe(host: GuiHost, opts: { dataDir: string; port?: number; host?: string; print(line: string): void; onLink?(url: string): void }): Promise<number> {
  const existing = runningServe(opts.dataDir);
  if (existing) {
    opts.print(`Fry is already serving at ${existing.url.replace(/#.*/, "")} (pid ${existing.pid}). \`fry gui\` opens a window on it; \`fry serve stop\` stops it.`);
    return 1;
  }
  const listen = opts.host ?? "127.0.0.1";
  if (isOffline() && !isHere(listen)) {
    opts.print("Offline mode: Fry serves this computer only. Leave --host out.");
    return 1;
  }
  const server = new GuiServer(host, {
    staticDir: webRoot(),
    ...(opts.port !== undefined ? { port: opts.port } : {}),
    host: listen,
    log: (line) => void process.stderr.write(`${line}\n`),
  });
  let url: string;
  try {
    url = await server.start();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    opts.print(code === "EADDRINUSE" ? `Port ${opts.port} is in use. Pick another with --port, or leave it out for a free one.` : `Could not start the server: ${(error as Error).message}`);
    return 1;
  }
  const file = serveFile(opts.dataDir);
  const info: ServeInfo = { pid: process.pid, url, host: listen, port: server.address.port, startedAt: Date.now() };
  writeFileSync(file, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  if (!LOOPBACK.has(listen)) {
    opts.print(`Warning: listening on ${listen}, so other computers on the network can reach this server. Anyone with the link below can drive Fry, which can run commands on this computer. The connection is not encrypted: use it only on a network you trust, or through an SSH tunnel.`);
  }
  opts.print(`Fry is serving at ${url.replace(/#.*/, "")}`);
  opts.print(`Open this link (it signs you in; keep it private):\n  ${url}`);
  opts.print("Ctrl+C or `fry serve stop` stops it.");
  opts.onLink?.(url);
  await new Promise<void>((done) => {
    const stop = () => done();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  opts.print("Stopping…");
  await server.stop();
  try {
    if (runningServe(opts.dataDir)?.pid === process.pid) rmSync(file);
  } catch {
    // Already gone.
  }
  return 0;
}

export function stopServe(dataDir: string, print: (line: string) => void): number {
  const info = runningServe(dataDir);
  if (!info) {
    rmSync(serveFile(dataDir), { force: true });
    print("Fry is not serving.");
    return 0;
  }
  process.kill(info.pid, "SIGTERM");
  print(`Stopped the server (pid ${info.pid}).`);
  return 0;
}

/** The link for a window: a folder becomes a route that starts a session there. */
export function windowLink(url: string, folder?: string): string {
  if (!folder) return url;
  const [base, fragment = ""] = url.split("#");
  return `${base}#/open/${encodeURIComponent(folder)}&${fragment}`;
}

const BROWSERS = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge", "microsoft-edge-stable"];
const MAC_BROWSERS = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    const candidate = join(dir, name);
    if (dir && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** A Chromium-family browser for an app window (no address bar), if one is installed. */
export function appBrowser(): string | undefined {
  if (process.env.FRY_BROWSER) return process.env.FRY_BROWSER;
  if (process.platform === "darwin") return MAC_BROWSERS.find((p) => existsSync(p));
  if (process.platform === "win32") {
    const roots = [process.env["PROGRAMFILES"], process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const root of roots) for (const rel of ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe"]) if (existsSync(join(root, rel))) return join(root, rel);
    return undefined;
  }
  for (const b of BROWSERS) {
    const found = onPath(b);
    if (found) return found;
  }
  return undefined;
}

/** Open the link in its own window, or in the default browser. Nothing is waited for. */
export function openWindow(url: string): string {
  const browser = appBrowser();
  const detached = { detached: true, stdio: "ignore" as const };
  if (browser) {
    spawn(browser, [`--app=${url}`], detached).on("error", () => {}).unref();
    return `Opened a window (${browser.split(/[\\/]/).pop()}).`;
  }
  const opener = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  spawn(opener[0] as string, opener[1] as string[], detached).on("error", () => {}).unref();
  return "Opened the default browser.";
}

/**
 * `fry gui [folder]`: open a window on the running server, or start one in the background
 * first (`fry serve`, detached, so closing the window or this terminal leaves it running).
 */
export async function guiCommand(opts: { dataDir: string; folder?: string; argv: string[]; print(line: string): void; wait?: number }): Promise<number> {
  let info = runningServe(opts.dataDir);
  if (!info) {
    const main = process.argv[1];
    if (!main) {
      opts.print("Could not find Fry's own program to start the server.");
      return 1;
    }
    const child = spawn(process.execPath, [main, "serve", ...opts.argv], { detached: true, stdio: "ignore", env: process.env });
    child.unref();
    const deadline = Date.now() + (opts.wait ?? 15_000);
    while (!info && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      info = runningServe(opts.dataDir);
    }
    if (!info) {
      opts.print("The server did not start. Run `fry serve` to see why.");
      return 1;
    }
    opts.print(`Started the server in the background (pid ${info.pid}). \`fry serve stop\` stops it.`);
  }
  opts.print(openWindow(windowLink(info.url, opts.folder ? resolve(opts.folder) : undefined)));
  return 0;
}
