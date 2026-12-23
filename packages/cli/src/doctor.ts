import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { gitBash, sandboxAvailable } from "@fry/core";
import { liveMissing, macHelperState, overlayStatus, startHelper, windowsHelperState } from "@fry/live";
import { findWhisper, staysLocal } from "./assistant/whisper.js";
import { type FryConfig, loadConfig, withProjectSettings } from "./config.js";

/**
 * `fry doctor` (Phase 6 §6.2): what works, what does not, and how to fix it. Checks only
 * look; they change nothing. Key values are never printed, only which providers have one.
 */

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  area: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

export interface DoctorContext {
  configDir: string;
  dataDir: string;
  cwd: string;
  version: string;
  env: NodeJS.ProcessEnv;
  /** Providers with a saved key. */
  keyProviders: () => string[];
  /** Agents Fry found. */
  agents: () => { id: string; name: string; status: string }[];
  /** Whether the default model resolves, and to what. */
  model: () => { ref?: string; ok: boolean; detail: string };
  gateway: () => { token: boolean; running?: string; approved: number; jobs: number };
  /** Injected for tests. */
  run?: (file: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; out: string }>;
  isTTY?: boolean;
  columns?: number;
}

export const KNOWN_CONFIG_KEYS = [
  "model", "effort", "cacheRetention", "mode", "permissions", "maxSteps", "smallModel", "context", "budget", "checkpoints", "sandbox",
  "fullscreen", "notify", "providers", "ollama", "fallback", "checks", "roles", "aliases", "gateway", "theme", "statusLine", "keybindings",
  "exec", "quality", "questions", "updates", "live", "claude", "agents", "$schema",
];

const MIN_NODE = [24, 11] as const;

function defaultRun(file: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((done) => {
    execFile(file, args, { timeout: timeoutMs, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0;
      done({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}

/** How this copy of Fry was installed, from where its own files are. */
export function installMethod(mainFile = fileURLToPath(import.meta.url)): { kind: "git" | "tarball" | "npm" | "unknown"; root: string } {
  let dir = dirname(mainFile);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, ".fry-install.json"))) return { kind: "tarball", root: dir };
    if (existsSync(join(dir, ".git")) && existsSync(join(dir, "pnpm-workspace.yaml"))) return { kind: "git", root: dir };
    dir = dirname(dir);
  }
  if (/[\\/]node_modules[\\/]fry-agent[\\/]/.test(mainFile)) return { kind: "npm", root: resolve(dirname(mainFile), "..") };
  return { kind: "unknown", root: resolve(dirname(mainFile), "..") };
}

/** What macOS lets Fry do, asked of the driver without opening any prompt. */
async function macLive(env: NodeJS.ProcessEnv): Promise<string> {
  const how = "`fry live --apps safari,notes`";
  if (!macHelperState(env).path) return `ready; its driver is compiled the first time · ${how}`;
  try {
    const helper = await startHelper({ env });
    const p = await helper.permissions!();
    await helper.stop();
    const host = p.host ?? "your terminal";
    if (!p.accessibility) return `needs your OK: turn on ${host} in System Settings › Privacy & Security › Accessibility`;
    return `ready in ${host}${p.screen ? "" : " · screen images are off (Screen Recording, optional)"} · ${how}`;
  } catch (error) {
    return `the driver did not start: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function runDoctor(ctx: DoctorContext): Promise<Check[]> {
  const run = ctx.run ?? defaultRun;
  const checks: Check[] = [];
  const add = (c: Check) => void checks.push(c);

  // Node and Fry
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const nodeOk = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  add({ area: "Node", status: nodeOk ? "ok" : "fail", detail: `Node ${process.versions.node}`, ...(nodeOk ? {} : { fix: `Fry needs Node ${MIN_NODE.join(".")} or newer: install it from nodejs.org or with nvm/fnm.` }) });
  const install = installMethod();
  add({ area: "Fry", status: "ok", detail: `${ctx.version}, ${install.kind === "git" ? `git checkout at ${install.root}` : install.kind === "tarball" ? `release install at ${install.root}` : install.kind === "npm" ? "npm global install" : `at ${install.root}`}` });

  // Config
  let config: FryConfig = {};
  try {
    config = loadConfig(ctx.configDir);
    const file = join(ctx.configDir, "config.json");
    const unknown = existsSync(file) ? Object.keys(JSON.parse(readFileSync(file, "utf8")) as object).filter((k) => !KNOWN_CONFIG_KEYS.includes(k)) : [];
    add({
      area: "Config",
      status: unknown.length ? "warn" : "ok",
      detail: existsSync(file) ? `${file}${unknown.length ? `: unknown key${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}` : ""}` : "no config file (defaults are used)",
      ...(unknown.length ? { fix: "Check the spelling against docs/user/configuration.md; unknown keys are ignored." } : {}),
    });
  } catch (error) {
    add({ area: "Config", status: "fail", detail: error instanceof Error ? error.message : String(error), fix: "Fix the JSON in the config file (a trailing comma is the usual cause)." });
  }
  try {
    const { ignored } = withProjectSettings(config, ctx.cwd, false);
    if (existsSync(join(ctx.cwd, ".fry", "settings.json"))) {
      add({ area: "Project settings", status: "ok", detail: `.fry/settings.json${ignored.length ? `; until you run \`fry trust\`, ignored: ${ignored.join(", ")}` : ""}` });
    }
  } catch (error) {
    add({ area: "Project settings", status: "fail", detail: error instanceof Error ? error.message : String(error), fix: "Fix the JSON in .fry/settings.json." });
  }

  // Data folder and database
  try {
    mkdirSync(ctx.dataDir, { recursive: true });
    accessSync(ctx.dataDir, constants.W_OK);
    const dbFile = join(ctx.dataDir, "fry.db");
    if (existsSync(dbFile)) {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      const sessions = (db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n;
      db.close();
      add({ area: "Data", status: "ok", detail: `${dbFile} · schema ${version} · ${sessions} session${sessions === 1 ? "" : "s"}` });
    } else add({ area: "Data", status: "ok", detail: `${ctx.dataDir} (no sessions yet)` });
    const mem = new DatabaseSync(":memory:");
    mem.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize = 'porter unicode61')");
    mem.close();
    add({ area: "Search", status: "ok", detail: "SQLite full-text search (FTS5) works" });
  } catch (error) {
    add({ area: "Data", status: "fail", detail: error instanceof Error ? error.message : String(error), fix: `Make ${ctx.dataDir} writable, or set FRY_HOME to a folder you own.` });
  }

  // Models and keys
  // Saved secrets that are not model keys, such as the Telegram bot token.
  const providers = ctx.keyProviders().filter((p) => p !== "telegram");
  const envKeys = Object.keys(ctx.env).filter((k) => /^(ANTHROPIC|OPENAI|GEMINI|OPENROUTER|GROQ|MISTRAL|DEEPSEEK|XAI)_API_KEY$/.test(k) && ctx.env[k]);
  const agents = ctx.agents();
  const ready = agents.filter((a) => a.status === "ready");
  const anyModel = providers.length > 0 || envKeys.length > 0 || ready.length > 0;
  add({
    area: "Keys",
    status: anyModel ? "ok" : "warn",
    detail: [providers.length ? `saved: ${providers.join(", ")}` : "", envKeys.length ? `environment: ${envKeys.join(", ")}` : ""].filter(Boolean).join(" · ") || "no API keys",
    ...(anyModel ? {} : { fix: "Run `fry auth set anthropic` (or another provider), or install an agent such as Claude Code and use --model agent/claude." }),
  });
  const model = ctx.model();
  add({ area: "Model", status: model.ok ? "ok" : "warn", detail: model.detail, ...(model.ok ? {} : { fix: "Pick a model with /model, or set \"model\" in the config." }) });
  add({
    area: "Agents",
    status: "ok",
    detail: ready.length ? `ready: ${ready.map((a) => a.id).join(", ")}` : "none installed (optional)",
  });

  // Sandbox and execution
  const git = await run("git", ["--version"], 5000);
  add({ area: "Checkpoints", status: git.code === 0 ? "ok" : "warn", detail: git.code === 0 ? git.out.split("\n")[0]! : "git not found", ...(git.code === 0 ? {} : { fix: "Install git: /undo and /rewind need it." }) });
  if (process.platform === "linux") {
    const sb = await sandboxAvailable({ network: "allowlist" });
    add({
      area: "Sandbox",
      status: sb.ok ? "ok" : config.sandbox?.enabled === true ? "fail" : "warn",
      detail: sb.ok ? "bubblewrap works; commands run sandboxed" : sb.reason,
      ...(sb.ok ? {} : { fix: "Install bubblewrap and socat (e.g. `sudo apt install bubblewrap socat`). On Ubuntu 24.04+ unprivileged user namespaces may also need allowing; see docs/user/permissions-and-safety.md." }),
    });
  } else add({ area: "Sandbox", status: "warn", detail: `no OS sandbox on ${process.platform} yet; shell commands ask before running`, fix: "Use --exec docker for an isolated shell." });
  const exec = (config as { exec?: { backend?: string; docker?: { image?: string }; ssh?: { host?: string } } }).exec;
  if (exec?.backend === "docker") {
    const info = await run("docker", ["info", "--format", "{{.ServerVersion}}"], 10_000);
    const image = exec.docker?.image ?? "node:24-bookworm";
    const has = info.code === 0 ? await run("docker", ["image", "inspect", image, "--format", "ok"], 10_000) : { code: 1, out: "" };
    add({
      area: "Exec: Docker",
      status: info.code !== 0 ? "fail" : has.code === 0 ? "ok" : "warn",
      detail: info.code !== 0 ? "Docker is not reachable" : `Docker ${info.out} · image ${image}${has.code === 0 ? "" : " not pulled yet"}`,
      ...(info.code !== 0 ? { fix: "Start Docker, or set exec.backend to local." } : has.code === 0 ? {} : { fix: `It is pulled on first use, or now with \`docker pull ${image}\`.` }),
    });
  } else if (exec?.backend === "ssh" && exec.ssh?.host) {
    const ssh = await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", exec.ssh.host, "true"], 15_000);
    const rsync = await run("rsync", ["--version"], 5000);
    // The rsync that comes with macOS cannot read the filter rules Fry uses.
    const apples = /openrsync/i.test(rsync.out);
    add({
      area: "Exec: SSH",
      status: ssh.code === 0 && rsync.code === 0 ? (apples ? "warn" : "ok") : "fail",
      detail: ssh.code === 0 ? `${exec.ssh.host} reachable${rsync.code === 0 ? "" : "; rsync missing locally"}${apples ? "; the rsync that comes with macOS cannot bring changes back" : ""}` : `${exec.ssh.host}: ${ssh.out.split("\n").at(-1) || "not reachable"}`,
      ...(ssh.code === 0 && rsync.code === 0 ? (apples ? { fix: "brew install rsync" } : {}) : { fix: "Check `ssh <host>` works without a password prompt (keys and known_hosts are yours to set up), and that rsync is installed on both ends." }),
    });
  }

  // Fry Live (Phases 8 and 9): optional.
  if (process.platform === "win32") {
    const bash = gitBash(ctx.env);
    add({ area: "Shell", status: bash ? "ok" : "warn", detail: bash ? `Git for Windows' bash at ${bash}` : "no bash: Fry cannot run shell commands", ...(bash ? {} : { fix: "winget install Git.Git" }) });
  }
  if (process.platform === "linux" || process.platform === "darwin" || process.platform === "win32") {
    const mac = process.platform === "darwin";
    const windows = process.platform === "win32";
    const missing = liveMissing(ctx.env);
    const desktop = ctx.env.XDG_CURRENT_DESKTOP ?? "";
    add({
      area: "Live control",
      status: missing.length === 0 ? "ok" : "warn",
      detail:
        missing.length === 0
          ? mac
            ? await macLive(ctx.env)
            : windows
              ? `ready${windowsHelperState(ctx.env).path ? "" : "; its driver is compiled the first time"} · \`fry live --apps notepad\``
            : `ready on ${desktop || "this desktop"}${/gnome/i.test(desktop) ? "" : " (made for GNOME; elsewhere taking over and switching apps may not work)"} · \`fry live --apps …\``
          : `not available (optional): needs ${missing.join("; ")}`,
      ...(missing.length === 0 ? {} : { fix: "See docs/user/live.md." }),
    });
    if (missing.length === 0) {
      const o = overlayStatus(ctx.env);
      if (!mac && !windows) add({
        area: "Live overlay",
        status: "ok",
        // No state: GNOME has not seen the files yet, which on Wayland takes a new login.
        detail: !o.installed ? "not installed (optional): marks on the screen, Hey Fry's orb, a status bar and hotkeys" : o.old ? "installed, from an earlier Fry: it has no orb for Hey Fry" : `installed${o.state ? ` · ${o.state.toLowerCase()}` : " · not loaded by GNOME yet"}`,
        ...(!o.installed ? { fix: "fry live --install-overlay" } : o.old ? { fix: "fry live --install-overlay, then log out and in" } : !o.state || !/active|enabled/i.test(o.state) ? { fix: "Log out and in, then: gnome-extensions enable fry-live@fry.dev" } : {}),
      });
      // Voice (§14.3): which speech to text `/voice on` would use.
      const stt = config.live?.voice?.stt ?? {};
      const keys = ctx.keyProviders();
      const has = (p: "openai" | "groq") => keys.includes(p) || Boolean(ctx.env[p === "openai" ? "OPENAI_API_KEY" : "GROQ_API_KEY"]);
      const sttText = stt.command?.length
        ? `local program ${stt.command[0]}`
        : stt.baseUrl
          ? `server at ${stt.baseUrl}`
          : stt.provider
            ? has(stt.provider)
              ? stt.provider
              : undefined
            : has("openai")
              ? "openai"
              : has("groq")
                ? "groq"
                : undefined;
      add({
        area: "Live voice",
        status: "ok",
        detail: sttText ? `speech to text: ${sttText} · /voice on, or fry live --voice` : "off (optional): needs speech to text",
        ...(sttText ? {} : { fix: "fry auth set openai (or groq), or set live.voice.stt to a local whisper; see docs/user/live.md" }),
      });
      // Hey Fry (Phase 10 §4): its name is heard only with speech to text on this computer.
      const ears = findWhisper(stt, ctx.dataDir);
      const local = (ears.program !== undefined && ears.model !== undefined) || staysLocal(stt);
      add({ area: "Hey Fry", status: "ok", detail: local ? "ready: say its name once `fry hey` runs" : "cannot hear its name yet (optional)", ...(local ? {} : { fix: "fry hey setup" }) });
    }
  }

  // Gateway
  const gw = ctx.gateway();
  add({
    area: "Gateway",
    status: "ok",
    detail: gw.running ? `running · ${gw.running} · ${gw.approved} approved · ${gw.jobs} jobs` : gw.token ? `Telegram token set · not running · ${gw.jobs} jobs (they run only while \`fry gateway\` runs)` : "not set up (optional)",
  });

  // Terminal
  const term = ctx.env.TERM ?? "";
  const colour = ctx.env.NO_COLOR ? "no colour (NO_COLOR)" : ctx.env.COLORTERM === "truecolor" || ctx.env.COLORTERM === "24bit" ? "true colour" : "256 colours or fewer";
  const clip = [];
  for (const tool of ["wl-copy", "xclip", "xsel", "pbcopy"]) if ((await run("sh", ["-c", `command -v ${tool}`], 3000)).code === 0) clip.push(tool);
  add({
    area: "Terminal",
    status: term === "dumb" || (ctx.isTTY === false) ? "warn" : "ok",
    detail: `${term || "TERM unset"} · ${colour}${ctx.columns ? ` · ${ctx.columns} columns` : ""} · clipboard: ${clip[0] ?? "OSC 52 only"}`,
    ...(term === "dumb" ? { fix: "Run Fry in a real terminal emulator for the full-screen UI." } : {}),
  });
  return checks;
}

const MARK: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗" };

export function formatChecks(checks: readonly Check[]): string {
  const width = Math.max(...checks.map((c) => c.area.length));
  const lines = checks.flatMap((c) => [`${MARK[c.status]} ${c.area.padEnd(width)}  ${c.detail}`, ...(c.fix ? [`  ${" ".repeat(width)}  → ${c.fix}`] : [])]);
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  lines.push("", fails ? `${fails} problem${fails > 1 ? "s" : ""} to fix${warns ? `, ${warns} warning${warns > 1 ? "s" : ""}` : ""}.` : warns ? `Fry works; ${warns} warning${warns > 1 ? "s" : ""}.` : "Everything looks good.");
  return lines.join("\n");
}
