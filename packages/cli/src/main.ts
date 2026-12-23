#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import {
  acceptConfigChanges,
  ConfigWatch,
  type Effort,
  builtinTools,
  EventLog,
  exportJsonl,
  exportTrajectory,
  exportMarkdown,
  receiptMarkdown,
  receiptOf,
  FRY_VERSION,
  fryPaths,
  listProfiles,
  MemoryStore,
  JobStore,
  type ModelInfo,
  type ModelProvider,
  isAgentModel,
  modelRef,
  PERMISSION_MODES,
  UNRESTRICTED,
  UNRESTRICTED_WARNING,
  type PermissionMode,
  Redactor,
  Session,
  SessionBusyError,
  type SessionOptions,
  shortId,
  Checkpoints,
  type SandboxConfig,
  sandboxAvailable,
  applyExecFlag,
  TrustStore,
  withBuiltinAgents,
  DEFAULT_QUALITY,
  type QualitySettings,
  returnedLine,
} from "@fry/core";
import { DEFAULT_MODEL_ORDER } from "@fry/providers";
import { ChatApp, type GatewayControl, modelLabel, ProcessTerminal, relativeTime, renderTranscript, Theme } from "@fry/tui";
import { runAcpServer } from "./acp-server.js";
import { AGENTS_SAFETY_NOTE, agentsCommand, createAgentHost } from "./agents.js";
import { authCommand } from "./auth-command.js";
import { memoryCommand, searchCommand } from "./memory-command.js";
import { cronCommand } from "./cron-command.js";
import { qualityFrom, qualityOptions } from "./quality.js";
import { checkpointStoreDir, type EvalFlags, evalCommand } from "./eval-command.js";
import { type DoctorContext, formatChecks, runDoctor } from "./doctor.js";
import { updateCommand, updateNotice } from "./update.js";
import { AccessStore } from "./gateway/access.js";
import { gatewayCommand, gatewayStatus, telegramToken, sendToPhone } from "./gateway/command.js";
import { Gateway } from "./gateway/core.js";
import { TelegramAdapter, telegramGetMe } from "./gateway/telegram.js";
import type { GatewayConfig } from "./gateway/core.js";
import { AuthStore, KEY_PROVIDERS, readSecret } from "./auth.js";
import { voiceTranscriber } from "./voice-stt.js";
import { DELEGATE_OPTIONS, DELEGATE_USAGE, delegateCommand, delegateLauncher } from "./delegate.js";
import { buildProvider, modelsCommand } from "./models.js";
import { runMcpServer } from "./mcp-server.js";
import { createWorkerHost, type WorkerHost } from "./worker.js";
import { keepAwake, lastNight, nightAnswer, nightCommand } from "./night.js";
import { goOnText, lastElsewhere, PLACE_NAMES, settle, takeOver, watchWanted } from "./handover.js";
import { goOffline, isOffline, offlineReport } from "./offline.js";
import { findWhisper, staysLocal } from "./assistant/whisper.js";
import { loadConfig, updateUserConfig, withProjectSettings } from "./config.js";
import { extensionsReport, loadExtensions, projectRoot, secretFiles, webTools } from "./extensions.js";
import { mcpCommand, McpLogins } from "./mcp-logins.js";
import { systemControl } from "./assistant/system.js";
import { type WorkflowContext, workflowCommand, workflowLauncher } from "./workflows.js";
import { desktopNotifier, watchForNotifications } from "./notify.js";
import { createServeHost, guiCommand, runServe, stopServe } from "./serve/command.js";
import { remoteControl } from "./serve/remote.js";
import { PERSONA } from "./assistant/assistant.js";
import { heyCommand } from "./assistant/command.js";
import { terminalAsker } from "./assistant/setup.js";
import { shortcutsCommand, thisComputer } from "./assistant/shortcuts.js";
import { liveControl, liveWorkflowHost } from "./live-command.js";
import { routineFiles, routinesIn } from "./routine-command.js";
import { routineHost, routineProblem, routineRunner } from "./routine-run.js";
import { clearLiveLog, forgetLive, formatLiveStats, installOverlay, liveLog, liveStats, removeOverlay, windowsHelper } from "@fry/live";

const USAGE = `fry ${FRY_VERSION} — coding agent and personal assistant

Usage
  fry [prompt]              Start an interactive session (optionally sending a first message)
  fry -p <prompt>           Print one reply and exit (also reads the prompt from stdin)
  fry -c                    Continue the most recent session in this directory
  fry -r <id>               Resume a session by id
  fry sessions              List recent sessions in this directory (--all for every directory)
  fry search <words>        Search every past session (--json)
  fry memory                What Fry remembers (path: where the files are; forget <words>: remove an entry)
  fry profiles              List profiles (use one with --profile)
  fry gateway               Run Fry for chat (Telegram), scheduled jobs and webhooks; \`fry gateway help\` for setup and pairing
  fry cron add "<when>" "<prompt>"   Schedule a prompt ("every weekday at 9am"); \`fry cron help\` for more
  fry replay [id]           Print a session transcript from the log (default: most recent)
  fry export [id]           Write a session as Markdown (--format json for raw events, trajectory for steps, -o file;
                            --receipt: what changed and how it was checked, for a pull request)
  fry eval run|report|replay|tasks   Run the task set, compare agents, replay a session (fry eval for help)
  fry doctor                What works, what does not, and how to fix it (--json)
  fry update [check|rollback]   Update Fry; check only looks, rollback goes back a version
  fry models                Models from providers with a key (--all for every provider, --refresh for models.dev)
  fry auth set <provider>   Save an API key for a provider (anthropic, google, openai, groq, …)
  fry auth add <provider>   Add another key to a provider's pool (--label name)
  fry auth list             Show saved keys (labels and last four characters)
  fry auth remove <provider> [--label name]
  fry delegate <goal>       Split a goal into tasks for agents in git worktrees; verify, then merge what passes
                            (--agents claude,opencode  --check "pnpm test"  --review  --clean)
  fry agents                Coding agents Fry can drive (--all, --refresh for the ACP registry)
  fry gui [folder]          Open Fry in its own window (starts \`fry serve\` in the background if needed)
  fry serve                 Serve the GUI on 127.0.0.1 and print its link (--port, --host; \`fry serve stop\`)
  fry live [instruction] --apps a,b   Let Fry see and use these apps on the screen (--apps all;
                            --test-session for a private screen; --forget to ask the desktop again;
                            --install-overlay for marks, a status bar and hotkeys in GNOME;
                            --voice to talk to it: see /voice)
  fry hey                   Voice assistant: say "Hey Fry" and it does it (\`fry hey help\` for start, talk, stop, setup)
  fry shortcuts install     Add Fry and Hey Fry to this computer's apps, with a hotkey (--login: start with the computer; status, remove)
  fry live log [clear]      What Fry did on the screen in the last 30 days
  fry routine [show|ok|remove <name>]   Things Fry does the same way each time, without a model
  fry live stats [session]  How live control went: batches, actions a minute, gates, takeovers (--all)
  fry acp                   Run Fry as an ACP agent on stdio, for Zed, JetBrains or another manager
  fry mcp [--mode plan]     Run Fry as an MCP server on stdio (fry_run, fry_sessions, fry_workflow)
  fry mcp login <server>    Sign in to an MCP server in the browser (list, logout <server>)
  fry trust [path]          Trust a folder: its .fry/settings.json may then allow tools and set the mode
  fry untrust [path]        Stop trusting a folder
  fry trust list            List trusted folders
  fry extensions            List skills, commands, agents, hooks and MCP servers for this folder
  fry here                  Go on here with the session that is open on your phone, in the browser or by voice
  fry night <list> --budget <usd>   Work through a list of tasks, each in its own copy; \`fry night\` is the report
  fry offline               What leaves this computer (with --offline: nothing, and what is used instead)
  fry workflow list         List workflows (project, user and built-in)
  fry workflow run <name> [key=value …]   Run a workflow; steps print as they finish
  fry workflow resume <run> Continue a stopped run without repeating finished steps
  fry workflow runs         List recent runs; \`fry workflow show <run>\` shows one

Options
  -m, --model <name>        Model, e.g. sonnet, gemini, groq/…, ollama/…, role:planner, agent/claude, demo
  -e, --effort <level>      Reasoning effort: off, low, medium, high, max
      --mode <mode>         Permissions: ask (default), auto-edit, auto, full, plan
      --unrestricted        No questions and no limits, for this session only: no sandbox, rules or gates
      --offline             Nothing leaves this computer: only models, speech and search that run here
      --exec <where>        Run shell commands locally (default), in docker, or on ssh:<host>
      --json                With -p, print events as JSON lines
      --inline              Draw below the prompt in the normal screen instead of using the whole terminal
  -P, --profile <name>      Use a separate profile: its own config, keys, memory, sessions, chats and jobs
  -h, --help                Show this help
  -v, --version             Show the version

Keys come from the environment (ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY,
OPENROUTER_API_KEY) or from \`fry auth set\`. With no key, Fry uses an offline demo model.
With -p, calls that would need approval are refused unless --mode or a rule allows them.`;

/** Commands that work for someone or something else than the person typing, or choose the mode themselves. */
const OWN_MODE_COMMANDS = new Set(["acp", "mcp", "serve", "gui", "hey", "shortcuts", "gateway", "cron", "workflow", "workflows", "eval", "replay", "delegate", "night"]);
const EFFORTS = new Set(["off", "low", "medium", "high", "max"]);

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      login: { type: "boolean" },
      effort: { type: "string", short: "e" },
      print: { type: "boolean", short: "p" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string", short: "r" },
      mode: { type: "string" },
      unrestricted: { type: "boolean" },
      json: { type: "boolean" },
      inline: { type: "boolean" },
      label: { type: "string" },
      refresh: { type: "boolean" },
      ...DELEGATE_OPTIONS,
      all: { type: "boolean" },
      format: { type: "string" },
      receipt: { type: "boolean" },
      output: { type: "string", short: "o" },
      input: { type: "string", short: "i", multiple: true },
      profile: { type: "string", short: "P" },
      to: { type: "string" },
      name: { type: "string" },
      cwd: { type: "string" },
      budget: { type: "string" },
      workflow: { type: "string" },
      routine: { type: "string" },
      loud: { type: "boolean" },
      "print-service": { type: "boolean" },
      tasks: { type: "string" },
      runner: { type: "string", multiple: true },
      repeat: { type: "string" },
      keep: { type: "boolean" },
      set: { type: "string" },
      jobs: { type: "string" },
      "max-cost": { type: "string" },
      quality: { type: "string" },
      exec: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      compare: { type: "string", multiple: true },
      apps: { type: "string" },
      "test-session": { type: "boolean" },
      voice: { type: "boolean" },
      forget: { type: "boolean" },
      "install-overlay": { type: "boolean" },
      "remove-overlay": { type: "boolean" },
      in: { type: "string" },
      offline: { type: "boolean" },
      hours: { type: "string" },
      "at-once": { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });

  if (values.help) return print(USAGE);
  if (values.version) return print(FRY_VERSION);

  let paths: ReturnType<typeof fryPaths>;
  try {
    paths = fryPaths(process.env, values.profile ?? process.env.FRY_PROFILE);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  // Child processes (agents, workers, the gateway's runs) stay in the same profile.
  if (paths.profile) process.env.FRY_PROFILE = paths.profile;
  if (positionals[0] === "here" && positionals.length === 1) {
    // Before anything is read: the session's folder decides about the settings, too.
    const log = new EventLog(paths.db);
    try {
      const row = lastElsewhere(log, paths.data);
      if (!row) return fail("There is no session to bring here.");
      process.stderr.write(`fry: “${row.title ?? shortId(row.id)}” in ${row.cwd}\n`);
      const atWork = await takeOver(log, paths.data, row.id, "terminal");
      process.chdir(row.cwd);
      values.resume = row.id;
      positionals.splice(0, 1, ...(atWork ? [goOnText("terminal")] : []));
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    } finally {
      log.close();
    }
  }
  const cwd = process.cwd();
  const [command, ...rest] = positionals;
  if (values.offline || process.env.FRY_OFFLINE === "1") goOffline();
  else {
    // The setting counts for every command, also those that need no other one.
    try {
      loadConfig(paths.config);
    } catch {
      // Said where the settings are used.
    }
  }
  if (isOffline()) {
    if (command === "update" || command === "gateway" || command === "agents") return fail(`\`fry ${command}\` needs the internet, and Fry is in offline mode.`);
    if (values.unrestricted) return fail("Use either --offline or --unrestricted: without limits, nothing keeps a command off the internet.");
    if (values.exec?.startsWith("ssh")) return fail("Offline mode runs commands on this computer only.");
  }
  if (command === "update") {
    try {
      if (rest[0] && rest[0] !== "check" && rest[0] !== "rollback") return fail("Usage: fry update [check | rollback]");
      return await updateCommand({ ...(rest[0] === "check" ? { check: true } : {}), ...(rest[0] === "rollback" ? { rollback: true } : {}) }, { version: FRY_VERSION, print: (l) => void print(l), confirm: askYesNo });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  if (command === "profiles") {
    const names = [...new Set([...listProfiles(), ...(paths.profile ? [paths.profile] : [])])].sort();
    print(["default", ...names].map((n) => `${n === (paths.profile ?? "default") ? "*" : " "} ${n}`).join("\n"));
    return print("Use one with `fry --profile <name>` (or FRY_PROFILE). A new name creates the profile on first use.");
  }
  if (command === "serve" && rest[0] === "stop") return stopServe(paths.data, (l) => void print(l));
  if (command === "gui") {
    const passOn = [...(values.port ? ["--port", values.port] : []), ...(values.host ? ["--host", values.host] : []), ...(values.model ? ["--model", values.model] : [])];
    return await guiCommand({ dataDir: paths.data, ...(rest[0] ? { folder: rest[0] } : {}), argv: passOn, print: (l) => void print(l) });
  }
  if (command === "serve" && rest.length > 0) return fail("Usage: fry serve [--port N] [--host ADDRESS] | fry serve stop");
  const auth = new AuthStore(paths.config);
  if (command === "auth") {
    const { pi } = await buildProvider(loadConfig(paths.config), { version: FRY_VERSION, auth, dataDir: paths.data, ollama: false });
    return await authCommand(rest, { auth, pi, print: (l) => void print(l), fail: (m) => void fail(m) }, values.label ? { label: values.label } : {});
  }

  const trust = new TrustStore(paths.config);
  if (command === "trust" || command === "untrust") return trustCommand(trust, command, rest, cwd);

  const trusted = trust.isTrusted(cwd);
  const { config, ignored } = withProjectSettings(loadConfig(paths.config), cwd, trusted);
  // MCP servers start later; until the UI exists their notices go to stderr.
  let noticeSink: (text: string) => void = (text) => void process.stderr.write(`${text}\n`);
  let quality: QualitySettings;
  try {
    quality = qualityFrom(config, values.quality);
  } catch (error) {
    if (values.quality) return fail(error instanceof Error ? error.message : String(error));
    process.stderr.write(`fry: config.json: ${error instanceof Error ? error.message : String(error)}\n`);
    quality = DEFAULT_QUALITY;
  }
  const ext = loadExtensions({ ...(quality.habits ? { habits: true } : {}), cwd, configDir: paths.config, trusted, version: FRY_VERSION, onNotice: (text) => noticeSink(text) });
  const agents = withBuiltinAgents(ext.agents);
  if (command === "extensions") {
    ext.mcp?.start();
    await ext.mcp?.ready();
    print(extensionsReport(ext));
    await ext.mcp?.close();
    return 0;
  }
  if (command === "mcp" && ["login", "logout", "list"].includes(rest[0] ?? "")) {
    const code = await mcpCommand(rest, { mcp: ext.mcp, untrusted: ext.untrusted.filter((u) => u.startsWith("MCP")), open: (page) => systemControl().openUrl(page), print: (l) => void print(l) });
    await ext.mcp?.close();
    return code;
  }
  if (command === "agents") return await agentsCommand(rest, { config, dataDir: paths.data, print: (l) => void print(l), style: new Theme() });
  if (command === "shortcuts") return shortcutsCommand([...rest, ...(values.login ? ["--login"] : [])], thisComputer((l) => void print(l), process.platform === "win32" ? await windowsHelper({ onBuild: () => print("Building Fry's driver for this computer (once)…") }) : undefined));
  if (command === "live" && rest[0] === "log" && rest.length <= 2) {
    if (rest[1] === "clear") return print(`Deleted ${clearLiveLog(paths.data)} day(s) of what was done on the screen.`);
    return print(liveLog(paths.data, 200));
  }
  if (command === "routine" || command === "routines") {
    const out = await routineFiles(routinesIn(paths), rest.join(" "), process.stdin.isTTY ? (question, text) => (print(text), askYesNo(question)) : undefined);
    return out ? (out.level === "warning" ? fail(out.text) : print(out.text)) : fail("Usage: fry routine [list | show <name> | ok <name> | remove <name>]. Fry does them in a chat with /live on (/routine <name>), or when you say them to Hey Fry.");
  }
  if (command === "live" && values.forget && process.platform === "darwin") return print("macOS keeps this permission itself: turn your terminal off in System Settings › Privacy & Security › Accessibility.");
  if (command === "live" && values.forget) {
    return print(forgetLive(paths.data) ? "Forgot the desktop's permission: the next live session asks again." : "There was no saved permission to forget.");
  }
  if (command === "live" && (values["install-overlay"] || values["remove-overlay"]) && process.platform === "darwin") return print("On macOS the marks, the menu bar item and the hotkeys are built in: there is nothing to install.");
  if (command === "live" && values["install-overlay"]) {
    try {
      const dest = installOverlay();
      return print(`Installed Fry Live's overlay in ${dest}.\nGNOME on Wayland finds a new extension after you log out and back in. Then turn it on with:\n  gnome-extensions enable fry-live@fry.dev\nIt draws nothing until Fry Live runs. Remove it with: fry live --remove-overlay`);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  if (command === "live" && values["remove-overlay"]) {
    return print(removeOverlay() ? "Removed Fry Live's overlay. Log out and back in to unload it." : "The overlay is not installed.");
  }
  const agentHost = createAgentHost(config, paths.data, { version: FRY_VERSION });
  const built = await buildProvider(config, { version: FRY_VERSION, auth, dataDir: paths.data, agents: () => agentHost.list() });
  const provider = built.provider;
  const log = new EventLog(paths.db);

  try {
    if (command === "sessions") return listSessions(log, values.all ? undefined : cwd);
    if (command === "live" && rest[0] === "stats" && rest.length <= 2) {
      const rows = rest[1] ? [log.findSession(rest[1])].filter((r) => r !== undefined) : log.listSessions({ limit: values.all ? 100_000 : 200 });
      if (rest[1] && rows.length === 0) return fail(`No session matches "${rest[1]}". Run \`fry sessions\` to list them.`);
      for (const line of formatLiveStats(liveStats(rows.map((r) => log.events(r.id))))) print(line);
      return 0;
    }
    if (command === "search") return searchCommand(rest, { log, print: (l) => void print(l), json: values.json ?? false });
    if (command === "memory") {
      return await memoryCommand(rest, {
        memory: new MemoryStore({ configDir: paths.config, dataDir: paths.data, cwd }),
        print: (l) => void print(l),
        ...(process.stdin.isTTY ? { confirm: askYesNo } : {}),
      });
    }
    if (command === "replay") return replay(log, cwd, rest[0]);
    if (command === "export") return exportSession(log, cwd, rest[0], values.receipt ? "receipt" : values.format, values.output);
    if (command === "eval") {
      const flags: EvalFlags = {
        ...(values.tasks ? { tasks: values.tasks } : {}),
        ...(values.model ? { model: values.model } : {}),
        ...(values.runner ? { runner: values.runner } : {}),
        ...(values.repeat ? { repeat: values.repeat } : {}),
        ...(values.label ? { label: values.label } : {}),
        ...(values.mode ? { mode: values.mode } : {}),
        ...(values.exec ? { exec: values.exec } : {}),
        ...(values.keep ? { keep: true } : {}),
        ...(values.set ? { set: values.set } : {}),
        ...(values.jobs ? { jobs: values.jobs } : {}),
        ...(values["max-cost"] ? { maxCost: values["max-cost"] } : {}),
        ...(values.quality ? { quality: values.quality } : {}),
        ...(values.all ? { all: true } : {}),
        ...(values.compare ? { compare: values.compare } : {}),
        ...(values.json ? { json: true } : {}),
        ...(values.in ? { in: values.in } : {}),
      };
      return await evalCommand(rest, flags, { dataDir: paths.data, log, cwd, version: FRY_VERSION, print: (l) => void print(l), fail });
    }
    if (command === "models") {
      return await modelsCommand({ all: values.all ?? false, refresh: values.refresh ?? false }, { pi: built.pi, dataDir: paths.data, config, resolve: built.resolve, style: new Theme(), print: (l) => void print(l) });
    }

    const effortArg = values.effort ?? config.effort;
    if (effortArg && !EFFORTS.has(effortArg)) return fail(`--effort must be one of: ${[...EFFORTS].join(", ")}`);
    const effort = effortArg as Effort | undefined;

    const modeArg = values.mode ?? config.mode;
    if (modeArg && !PERMISSION_MODES.includes(modeArg as PermissionMode)) return fail(`--mode must be one of: ${PERMISSION_MODES.join(", ")}`);
    if (values.unrestricted && (values.mode || OWN_MODE_COMMANDS.has(command ?? ""))) {
      return fail(values.mode ? "Use either --mode or --unrestricted." : `--unrestricted works in a session you start yourself (fry, fry -p, fry live), not with "fry ${command}".`);
    }
    if (values.unrestricted) process.stderr.write(`${UNRESTRICTED_WARNING}\n`);
    const mode = values.unrestricted ? UNRESTRICTED : (modeArg as PermissionMode | undefined);

    const statePath = join(paths.data, "state.json");
    const remembered = readState(statePath).lastModel;
    // fry live runs on the driver role when the routing file sets one (Phase 8 §12).
    const liveDriver = command === "live" && !values.model && config.roles?.driver ? "role:driver" : undefined;
    const chosen = built.here ? await chooseHere(provider, built.here, values.model, [liveDriver, config.model, remembered]) : await chooseModel(provider, values.model ?? liveDriver ?? config.model, remembered);
    const offline = {
      on: isOffline(),
      report: (m?: ModelInfo) => offlineReport({ ...(m && m.provider !== "demo" ? { model: modelRef(m), ...(built.here?.[m.provider] ? { at: built.here[m.provider]! } : {}) } : {}), config, speech: Boolean(findWhisper(config.live?.voice?.stt, paths.data).program && findWhisper(config.live?.voice?.stt, paths.data).model) || staysLocal(config.live?.voice?.stt) }),
    };
    if (command === "offline") return print(offline.report(chosen.model));
    const { model } = chosen;
    const doctorContext = (): DoctorContext => ({
      configDir: paths.config,
      dataDir: paths.data,
      cwd,
      version: FRY_VERSION,
      env: process.env,
      keyProviders: () => auth.providers(),
      agents: () => agentHost.list(),
      model: () =>
        model
          ? { ok: model.provider !== "demo", ref: modelRef(model), detail: model.provider === "demo" ? "the offline demo model (no model is set up)" : `${modelRef(model)}${chosen.notice ? ` · ${chosen.notice}` : ""}` }
          : { ok: false, detail: chosen.notice ?? "no model available" },
      gateway: () => {
        const status = gatewayStatus(paths.data);
        return { token: Boolean(telegramToken(auth)), ...(status ? { running: `pid ${status.pid}${status.bot ? ` as @${status.bot}` : ""}` } : {}), approved: new AccessStore(paths.data).allowed().length, jobs: new JobStore(paths.data).list().length };
      },
      isTTY: process.stdout.isTTY === true,
      ...(process.stdout.columns ? { columns: process.stdout.columns } : {}),
    });
    if (command === "doctor") {
      const checks = await runDoctor(doctorContext());
      print(values.json ? JSON.stringify(checks, null, 2) : formatChecks(checks));
      return checks.some((c) => c.status === "fail") ? 1 : 0;
    }
    if (!model) return fail(chosen.notice ?? "No model available.");

    if (command === "gateway" || command === "cron" || command === "night") {
      for (const n of built.notices) process.stderr.write(`fry: ${n}\n`);
      const jobs = new JobStore(paths.data);
      let host: WorkerHost | undefined;
      const makeHost = () =>
        (host ??= createWorkerHost({
          paths,
          auth,
          provider,
          log,
          model,
          defaultCwd: cwd,
          version: FRY_VERSION,
          agentBackends: agentHost,
          notice: (text) => void process.stderr.write(`fry: ${text}\n`),
          ...(built.roles.summariser ? { summariserModel: built.roles.summariser } : {}),
      ...(built.roles.guardian ? { guardianModel: built.roles.guardian } : {}),
      ...(built.roles.reviewer ? { reviewerModel: built.roles.reviewer } : {}),
        }));
      const gatewayConfig = config.gateway ?? {};
      const routines = routinesIn(paths);
      const doesRoutines = {
        routine: routineRunner({ dataDir: paths.data, routines, cardsDir: join(paths.config, "cards"), ...(config.live ? { config: config.live } : {}), notice: (t) => void process.stderr.write(`fry: ${t}\n`) }),
        routineProblem: (name: string, values: Record<string, string>) => routineProblem(routines, name, values),
      };
      const notifier = desktopNotifier((s) => void process.stderr.write(s));
      const access = new AccessStore(paths.data);
      if (command === "gateway") {
        return await gatewayCommand(values["print-service"] ? ["--print-service"] : rest, {
          dataDir: paths.data,
          configDir: paths.config,
          auth,
          jobs,
          config: gatewayConfig,
          print: (l) => void print(l),
          ...(process.stdin.isTTY ? { readSecret } : {}),
          host: makeHost,
          log,
          ...(values.model || config.gateway?.model || remembered ? { defaultModel: values.model ?? config.gateway?.model ?? remembered } : {}),
          isTrusted: (p) => trust.isTrusted(p),
          memory: (dir) => new MemoryStore({ configDir: paths.config, dataDir: paths.data, cwd: dir }),
          notify: notifier,
          ...doesRoutines,
          live: (notice) => liveControl({ dataDir: paths.data, routines: routinesIn(paths), cardsDir: join(paths.config, "cards"), ...(config.live ? { config: config.live } : {}), notice }),
        });
      }
      if (command === "night") {
        const stop = new AbortController();
        const onStop = () => stop.abort();
        process.once("SIGINT", onStop);
        process.once("SIGTERM", onStop);
        return await nightCommand(rest, {
          dataDir: paths.data,
          cwd,
          host: makeHost,
          print: (l) => void print(l),
          options: {
            ...(values.budget ? { budget: values.budget } : {}),
            ...(values.hours ? { hours: values.hours } : {}),
            ...(values["at-once"] ? { atOnce: values["at-once"] } : {}),
            ...(values.check ? { check: values.check } : {}),
            ...(values.mode ? { mode: values.mode as PermissionMode } : {}),
            ...(values.model ? { model: values.model } : {}),
          },
          ...(config.checks ? { checks: config.checks } : {}),
          notify: notifier,
          awake: keepAwake,
          signal: stop.signal,
        });
      }
      const running = gatewayStatus(paths.data) !== undefined;
      const owner = access.ownerChat();
      return await cronCommand(
        rest,
        {
          ...(values.to ? { to: values.to } : {}),
          ...(values.name ? { name: values.name } : {}),
          ...(values.cwd ? { cwd: values.cwd } : {}),
          ...(values.model ? { model: values.model } : {}),
          ...(values.mode ? { mode: values.mode } : {}),
          ...(values.budget ? { budget: values.budget } : {}),
          ...(values.workflow ? { workflow: values.workflow } : {}),
          ...(values.routine ? { routine: values.routine } : {}),
          ...(values.loud ? { loud: true } : {}),
          ...(values.input ? { input: values.input } : {}),
        },
        {
          jobs,
          cwd,
          print: (l) => void print(l),
          ...(owner ? { ownerChat: owner } : {}),
          gatewayRunning: running,
          routineProblem: doesRoutines.routineProblem,
          runNow: async (job) => {
            // Chat delivery needs the bot; without a token the result is shown here.
            const token = telegramToken(auth);
            const adapters = token && job.deliver !== "local" ? [new TelegramAdapter({ token, ...(gatewayConfig.telegramApiBase ? { apiBase: gatewayConfig.telegramApiBase } : {}) })] : [];
            const gateway = new Gateway({ adapters, access, host: makeHost(), jobs, dataDir: paths.data, config: gatewayConfig, notify: notifier, ...doesRoutines, log: (l) => void process.stderr.write(`${l}\n`) });
            const outcome = await gateway.run(Gateway.jobTask(job, Date.now()));
            jobs.finish(job.id, { at: Date.now(), status: outcome.status, ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}), cost: outcome.cost }, Date.now());
            return outcome;
          },
        },
      );
    }
    if (command === "hey") {
      if (chosen.notice) process.stderr.write(`fry: ${chosen.notice}\n`);
      const host = createWorkerHost({
        paths,
        auth,
        provider,
        log,
        model,
        defaultCwd: cwd,
        version: FRY_VERSION,
        agentBackends: agentHost,
        resolveModel: built.resolve,
        // The assistant answers each request itself (Phase 10 §6): the folder's mode does not count.
        mode: "ask",
        ...(built.roles.summariser ? { summariserModel: built.roles.summariser } : {}),
      });
      const jobs = new JobStore(paths.data);
      const assistantModel = values.model ?? config.assistant?.model;
      return await heyCommand(rest, {
        dataDir: paths.data,
        routines: routinesIn(paths),
        cardsDir: join(paths.config, "cards"),
        config: config.assistant ?? {},
        ...(config.live ? { live: config.live } : {}),
        print: (l) => void print(l),
        notify: desktopNotifier(() => {}),
        transcriber: () => voiceTranscriber(config.live?.voice?.stt, (p) => process.env[KEY_PROVIDERS[p] ?? ""] || auth.get(p)),
        geminiKey: () => process.env.GEMINI_API_KEY || auth.get("google"),
        places: {
          phone: (id) => sendToPhone(paths.data, id),
          here: async (id) => {
            const row = lastElsewhere(log, paths.data, id);
            if (!row) throw new Error("There is nothing open anywhere else.");
            const atWork = await takeOver(log, paths.data, row.id, "voice");
            return { id: row.id, cwd: row.cwd, atWork, ...(row.title ? { title: row.title } : {}) };
          },
          watch: (open, letGo) => watchWanted(paths.data, open, letGo),
        },
        openSession: (dir, own, about, resume) => {
          const use = values.model ?? own ?? assistantModel;
          const services = { jobs: { store: jobs, routineProblem: (name: string, values: Record<string, string>) => routineProblem(routinesIn(paths), name, values), defaults: { deliver: new AccessStore(paths.data).ownerChat() ?? ("local" as const), cwd: dir, createdBy: "gui" as const }, running: gatewayStatus(paths.data) !== undefined } };
          return host.open({ cwd: dir, mode: "ask", questions: true, services, systemPromptAppend: [PERSONA, about].filter(Boolean).join("\n\n"), ...(use ? { model: use } : {}), ...(resume ? { resumeId: resume.id } : {}) });
        },
        ...(process.stdin.isTTY && process.stdout.isTTY ? { ask: terminalAsker() } : {}),
        save: (assistant) => void updateUserConfig(paths.config, { assistant }),
        model: modelRef(model),
        startAtLogin: async () => void (await shortcutsCommand(["install", "--login"], thisComputer((l) => void print(l)))),
        jobsToday: () => {
          const end = new Date().setHours(24, 0, 0, 0);
          return jobs.list().filter((j) => j.enabled && j.nextRun !== undefined && j.nextRun < end).map((j) => j.name);
        },
        argv: [...(paths.profile ? ["--profile", paths.profile] : []), ...(values.model ? ["--model", values.model] : [])],
      });
    }
    if (command === "acp" || command === "mcp") {
      if (chosen.notice) process.stderr.write(`fry: ${chosen.notice}\n`);
      for (const n of built.notices) process.stderr.write(`fry: ${n}\n`);
      const host = createWorkerHost({
        paths,
        auth,
        provider,
        log,
        model,
        defaultCwd: cwd,
        version: FRY_VERSION,
        agentBackends: agentHost,
        ...(built.roles.summariser ? { summariserModel: built.roles.summariser } : {}),
      ...(built.roles.guardian ? { guardianModel: built.roles.guardian } : {}),
      ...(built.roles.reviewer ? { reviewerModel: built.roles.reviewer } : {}),
        ...(values.effort ? { effort: values.effort as Effort } : {}),
        // acp: an explicit --mode applies to every session; otherwise each folder's config decides.
        ...(command === "acp" && values.mode ? { mode: values.mode as PermissionMode } : {}),
      });
      if (command === "acp") return await runAcpServer(host);
      // mcp: --mode is the widest mode callers may ask for; plan unless given.
      return await runMcpServer(host, { mode: (values.mode as PermissionMode | undefined) ?? "plan" });
    }

    if (command === "serve") {
      if (chosen.notice) process.stderr.write(`fry: ${chosen.notice}\n`);
      for (const n of built.notices) process.stderr.write(`fry: ${n}\n`);
      const port = values.port !== undefined ? Number(values.port) : undefined;
      if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) return fail("--port must be a number from 0 to 65535.");
      const worker = createWorkerHost({
        paths,
        auth,
        provider,
        log,
        model,
        defaultCwd: cwd,
        version: FRY_VERSION,
        agentBackends: agentHost,
        resolveModel: built.resolve,
        ...(built.roles.summariser ? { summariserModel: built.roles.summariser } : {}),
        ...(built.roles.guardian ? { guardianModel: built.roles.guardian } : {}),
        ...(built.roles.reviewer ? { reviewerModel: built.roles.reviewer } : {}),
        ...(values.effort ? { effort: values.effort as Effort } : {}),
        ...(values.mode ? { mode: values.mode as PermissionMode } : {}),
      });
      const access = new AccessStore(paths.data);
      const host = createServeHost({
        worker,
        routineProblem: (name, values) => routineProblem(routinesIn(paths), name, values),
        log,
        provider,
        version: FRY_VERSION,
        dataDir: paths.data,
        configDir: paths.config,
        ...(config.checks ? { checks: config.checks } : {}),
        agents: () => agentHost.list(),
        agentsReport: () => agentsReportText(agentHost.list()),
        agentModels: async (agentId, dir) => (await agentHost.models?.(agentId, dir)) ?? [],
        doctor: async () => formatChecks(await runDoctor(doctorContext())),
        gateway: gatewayControl(paths.data, auth, config.gateway ?? {}),
        ...(config.theme ? { theme: config.theme } : {}),
        saveTheme: (name) => void updateUserConfig(paths.config, { theme: name }),
        saveKey: (providerId, key) => {
          auth.set(providerId === "gemini" ? "google" : providerId, key);
          return auth.path;
        },
        onModelChange: (ref) => {
          if (!ref.startsWith("demo")) writeState(statePath, { ...readState(statePath), lastModel: ref });
        },
        ownerChat: () => access.ownerChat(),
        offlineReport: (s) => offline.report(s.model),
        live: liveControl({
          dataDir: paths.data,
          routines: routinesIn(paths),
          cardsDir: join(paths.config, "cards"),
          ...(config.live ? { config: config.live } : {}),
          notice: (t) => void process.stderr.write(`fry: ${t}\n`),
          transcriber: () => voiceTranscriber(config.live?.voice?.stt, (p) => process.env[KEY_PROVIDERS[p] ?? ""] || auth.get(p)),
        }),
        gatewayRunning: () => gatewayStatus(paths.data) !== undefined,
      });
      return await runServe(host, { dataDir: paths.data, ...(port !== undefined ? { port } : {}), ...(values.host ? { host: values.host } : {}), print: (l) => void print(l) });
    }

    const smallModel = config.smallModel ? provider.resolveModel(config.smallModel) : undefined;
    let checkpoints: Checkpoints | undefined;
    if (config.checkpoints !== false) {
      const store = new Checkpoints({ workspace: cwd, storeDir: checkpointStoreDir(paths.data, cwd) });
      if ((await store.available()).ok) checkpoints = store;
    }

    // The sandbox fails closed when the user asked for it; by default it is used where it works.
    let sandbox: SandboxConfig | undefined;
    let sandboxNotice: string | undefined;
    if (config.sandbox?.enabled === true) sandbox = config.sandbox;
    else if (config.sandbox?.enabled !== false) {
      const check = await sandboxAvailable({ network: config.sandbox?.network ?? "allowlist" });
      if (check.ok) sandbox = config.sandbox ?? {};
      else sandboxNotice = `Shell commands are not sandboxed: ${check.reason}`;
    }

    // On the demo model, say what can be used instead, from what is really installed and set up.
    const hint = model.provider === "demo" && !values.model && !config.model ? await gettingStarted(provider, agentHost.list()) : undefined;
    let exec = config.exec;
    try {
      if (values.exec) exec = applyExecFlag(values.exec, config.exec);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    const execNotice = exec?.backend === "docker"
      ? `Shell commands run in a Docker container (${exec.docker?.image ?? "node:24-bookworm"}, network ${exec.docker?.network ?? "none"}) that sees only this folder.`
      : exec?.backend === "ssh"
        ? `Shell commands run on ${exec.ssh?.host} over SSH; this folder is synced there before each command and back after.`
        : undefined;
    const notices = [chosen.notice, ...built.notices, execNotice ?? sandboxNotice, ignored.length > 0 ? `Ignored from .fry/settings.json because this folder is not trusted: ${ignored.join(", ")}. Run \`fry trust\` to allow them.` : undefined].filter(Boolean);
    const notice = notices.length > 0 ? notices.join(" ") : undefined;

    const base: Omit<SessionOptions, "model"> = {
      log,
      provider,
      cwd,
      ...(exec && exec.backend && exec.backend !== "local" ? { exec } : {}),
      version: FRY_VERSION,
      configDir: paths.config,
      spillRoot: join(paths.data, "spill"),
      redactor: new Redactor(process.env, [...auth.values(), ...new McpLogins(paths.config).secrets()]),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode } : {}),
      ...(config.permissions ? { rules: config.permissions } : {}),
      ...(config.maxSteps ? { maxSteps: config.maxSteps } : {}),
      ...(config.cacheRetention ? { cacheRetention: config.cacheRetention } : {}),
      ...(config.context ? { context: config.context } : {}),
      ...(config.budget ? { budget: config.budget } : {}),
      ...(smallModel ? { smallModel } : {}),
      ...(built.roles.summariser ? { summariserModel: built.roles.summariser } : {}),
      ...(built.roles.guardian ? { guardianModel: built.roles.guardian } : {}),
      ...(built.roles.reviewer ? { reviewerModel: built.roles.reviewer } : {}),
      agentBackends: agentHost,
      ...(checkpoints ? { checkpoints } : {}),
      ...(sandbox ? { sandbox, secretFiles: secretFiles(paths.config, auth.path) } : {}),
      agentSearch: true,
      tools: builtinTools({ agents, extra: ext.tools, memory: true, schedule: true, ...webTools(config, auth) }),
      memory: new MemoryStore({ configDir: paths.config, dataDir: paths.data, cwd }),
      services: {
        jobs: {
          store: new JobStore(paths.data),
          routineProblem: (name, values) => routineProblem(routinesIn(paths), name, values),
          defaults: { deliver: new AccessStore(paths.data).ownerChat() ?? "local", cwd, createdBy: "tui" },
          running: gatewayStatus(paths.data) !== undefined,
        },
      },
      agents,
      helpers: { ...config.helpers, dataDir: paths.data, ...(config.checks ? { checks: config.checks } : {}) },
      ...(ext.hooks ? { hooks: ext.hooks } : {}),
      ...qualityOptions(quality, { dataDir: paths.data, cwd, ...(config.taste === false ? { taste: false } : {}) }),
    };
    ext.mcp?.start();
    const wfContext: WorkflowContext = { base, cwd, configDir: paths.config, trusted, agents, dataDir: paths.data, agentBackends: agentHost, resolveModel: built.resolve };
    if (command === "workflow" || command === "workflows") {
      wfContext.live = routineHost(routineRunner({ dataDir: paths.data, routines: routinesIn(paths), cardsDir: join(paths.config, "cards"), ...(config.live ? { config: config.live } : {}) }));
      return await workflowCommand(wfContext, model, mode ?? "ask", rest, values.input ?? [], print);
    }
    if (command === "delegate") {
      const args = process.argv.slice(process.argv.indexOf("delegate") + 1);
      if (args.length === 0) return print(DELEGATE_USAGE);
      return await delegateCommand(args, {
        workflow: wfContext,
        model,
        mode: mode ?? "ask",
        dataDir: paths.data,
        resolveModel: built.resolve,
        agentBackends: agentHost,
        ...(config.checks ? { checks: config.checks } : {}),
        print: (l) => void print(l),
      });
    }
    // Interactive sessions only: a piped run has nobody looking away.
    const interactive = !values.print && process.stdout.isTTY && process.stdin.isTTY;
    // Files that start programs, changed by this session, wait for `fry trust` next time.
    const configWatch = trusted ? new ConfigWatch(paths.config, projectRoot(cwd)) : undefined;
    const watched = (session: Session): Session => {
      if (interactive && config.notify !== false) watchForNotifications(session, config.notify || {});
      if (configWatch) {
        session.subscribe((e) => {
          if (e.type !== "turn.ended") return;
          const changed = configWatch.record();
          if (changed.length > 0) session.notice("warning", `This turn changed ${changed.map((f) => relative(cwd, f) || f).join(", ")}, which can start programs. ${changed.length === 1 ? "It" : "They"} will not load again until you read ${changed.length === 1 ? "it" : "them"} and run \`fry trust\`.`);
        });
      }
      return session;
    };
    // The session the terminal shows now, for /remote.
    let current: Session | undefined;
    // Somebody is here to answer questions only when the chat is on screen.
    const asks = interactive && config.questions !== "never" ? { questions: config.questions ?? ("normal" as const) } : {};
    const newSession = (m: ModelInfo) => (current = watched(Session.create({ ...base, ...asks, model: m })));
    const openSession = (id: string, m: ModelInfo) => (current = watched(Session.resume(id, { ...base, ...asks, model: m })));
    if (ext.mcp) ext.mcp.ask = async (...form) => (await current?.askForServer(...form)) ?? { action: "decline" };

    let session: Session;
    if (values.resume) {
      const row = log.findSession(values.resume);
      if (!row) return fail(`No session matches "${values.resume}". Run \`fry sessions\` to list them.`);
      session = openSession(row.id, model);
    } else if (values.continue) {
      const row = log.listSessions({ cwd, limit: 1 })[0];
      session = row ? openSession(row.id, model) : newSession(model);
    } else {
      session = newSession(model);
    }

    const isLive = command === "live";
    const promptText = (isLive ? rest : positionals).join(" ").trim();
    let liveNotice: (text: string) => void = (text) => void process.stderr.write(`fry: ${text}\n`);
    let liveHeard: (text: string) => void = (text) => void process.stderr.write(`fry: heard "${text}"\n`);
    const live = liveControl({
      dataDir: paths.data,
      routines: routinesIn(paths),
      cardsDir: join(paths.config, "cards"),
      ...(config.live ? { config: config.live } : {}),
      ...(values["test-session"] ? { testSession: true } : {}),
      notice: (t) => liveNotice(t),
      transcriber: () => voiceTranscriber(config.live?.voice?.stt, (p) => process.env[KEY_PROVIDERS[p] ?? ""] || auth.get(p)),
      heard: (text, intent) => {
        if (intent.kind !== "ignore") liveHeard(text);
      },
    });
    // Workflow steps with `live:` borrow this terminal's live control (Phase 8 §14.5).
    wfContext.live = liveWorkflowHost(live, routineRunner({ dataDir: paths.data, routines: routinesIn(paths), cardsDir: join(paths.config, "cards"), ...(config.live ? { config: config.live } : {}) }));
    let liveStarted: string | undefined;
    if (isLive) {
      if (!values.apps && !config.live?.apps) return fail(`Name the apps Fry may use: fry live --apps ${process.platform === "darwin" ? "safari,notes" : "firefox,files"} (or --apps all).`);
      try {
        const out = await live.command(values.apps ?? "", session);
        if (!live.running()) return fail(out.text);
        liveStarted = out.text;
        if (values.voice) liveStarted += `\n${(await live.voice("on")).text}`;
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    if (values.print || !process.stdout.isTTY || !process.stdin.isTTY) {
      const text = promptText || (process.stdin.isTTY ? "" : await readStdin());
      if (!text) {
        await live.close();
        return fail("Nothing to send. Pass a prompt, or pipe one on stdin.");
      }
      if (liveStarted) process.stderr.write(`fry: ${liveStarted}\n`);
      try {
        return await headless(session, text, values.json ?? false);
      } finally {
        await live.close();
      }
    }

    const memoryStore = new MemoryStore({ configDir: paths.config, dataDir: paths.data, cwd });
    const workflows = workflowLauncher(wfContext);
    const delegate = delegateLauncher(wfContext, { dataDir: paths.data, ...(config.checks ? { checks: config.checks } : {}) });
    const remote = remoteControl(
      {
        version: FRY_VERSION,
        defaultCwd: cwd,
        log,
        provider,
        agents: () => agentHost.list(),
        agentsReport: () => agentsReportText(agentHost.list()),
        agentModels: async (agentId, dir) => (await agentHost.models?.(agentId, dir)) ?? [],
        doctor: async () => formatChecks(await runDoctor(doctorContext())),
        gateway: gatewayControl(paths.data, auth, config.gateway ?? {}),
        ...(config.theme ? { theme: config.theme } : {}),
        saveTheme: (name) => void updateUserConfig(paths.config, { theme: name }),
        saveKey: (providerId, key) => {
          auth.set(providerId === "gemini" ? "google" : providerId, key);
          return auth.path;
        },
        onModelChange: (ref) => {
          if (!ref.startsWith("demo")) writeState(statePath, { ...readState(statePath), lastModel: ref });
        },
        offlineReport: (s) => offline.report(s.model),
        dataDir: paths.data,
        memory: () => memoryStore,
      },
      () => current ?? session,
      (s) => ({ session: s, cwd, commands: ext.commands, skills: ext.skills, extensionsReport: () => extensionsReport(ext), workflows, delegate, workflowContext: wfContext, memory: memoryStore }),
    );
    const app = new ChatApp({
      terminal: new ProcessTerminal(),
      session,
      provider,
      log,
      version: FRY_VERSION,
      cwd,
      newSession,
      openSession,
      ...(notice ? { notice } : {}),
      commands: ext.commands,
      skills: ext.skills,
      extensionsReport: () => extensionsReport(ext),
      workflows,
      delegate,
      remote,
      offline,
      places: {
        phone: (s) => sendToPhone(paths.data, s.id),
        here: async (id) => {
          const row = lastElsewhere(log, paths.data, id);
          if (!row) throw new Error("There is no session in another place.");
          if (row.cwd !== cwd) throw new Error(`That session is in ${row.cwd}. Start Fry there: \`fry here\` does it for you, in any folder.`);
          const atWork = await takeOver(log, paths.data, row.id, "terminal");
          return { id: row.id, ...(row.title ? { title: row.title } : {}), ...(atWork ? { goOn: goOnText("terminal") } : {}) };
        },
      },
      night: (arg) => nightAnswer(paths.data, arg, lastNight(paths.data, cwd) ? cwd : undefined),
      live,
      agentsReport: () => agentsReportText(agentHost.list()),
      agents: () => agentHost.list(),
      agentModels: async (agentId) => (await agentHost.models?.(agentId, cwd)) ?? [],
      refreshAgents: () => agentHost.refresh?.(),
      memory: memoryStore,
      gateway: gatewayControl(paths.data, auth, config.gateway ?? {}),
      ...(hint ? { hint } : {}),
      onModelChange: (ref) => {
        // A model picked in the app is the default next time, unless --model or config says otherwise.
        if (!ref.startsWith("demo")) writeState(statePath, { ...readState(statePath), lastModel: ref });
      },
      saveKey: (providerId, key) => {
        auth.set(providerId === "gemini" ? "google" : providerId, key);
        return auth.path;
      },
      fullscreen: !values.inline && config.fullscreen !== false,
      doctor: async () => formatChecks(await runDoctor(doctorContext())),
      // First run: no config file, no model ever picked, none asked for.
      ...(!existsSync(join(paths.config, "config.json")) && !remembered && !values.model && !readState(statePath).welcomed
        ? {
            welcome: {
              done: (ref: string | undefined) => {
                writeState(statePath, { ...readState(statePath), welcomed: true, ...(ref ? { lastModel: ref } : {}) });
                if (ref) {
                  try {
                    updateUserConfig(paths.config, { model: ref });
                  } catch {
                    // The state file still remembers it.
                  }
                }
              },
            },
          }
        : {}),
      ...(config.theme ? { theme: config.theme } : {}),
      themesDir: join(paths.config, "themes"),
      saveTheme: (name) => void updateUserConfig(paths.config, { theme: name }),
      keybindings: config.keybindings ?? join(paths.config, "keybindings.json"),
      ...(config.statusLine ? { statusLine: config.statusLine } : {}),
    });
    noticeSink = (text) => app.showNotice("warning", text);
    liveNotice = (text) => app.showNotice("warning", text);
    liveHeard = (text) => app.showNotice("info", `🎙 ${text}`);
    if (liveStarted) app.showNotice("success", liveStarted);
    watchWanted(
      paths.data,
      () => (current ? [current] : [session]),
      async (s, by) => {
        await settle(s);
        app.letGo(PLACE_NAMES[by]);
      },
    );
    const done = app.run();
    if (config.updates?.check) {
      void updateNotice(FRY_VERSION, { ...(readState(statePath).lastUpdateCheck ? { lastCheck: readState(statePath).lastUpdateCheck! } : {}) }).then(({ checked, notice }) => {
        if (checked) writeState(statePath, { ...readState(statePath), lastUpdateCheck: new Date().toISOString() });
        if (notice) app.showNotice("info", notice);
      });
    }
    if (promptText) app.submit(promptText);
    await done;
    return 0;
  } finally {
    await ext.mcp?.close();
    log.close();
  }
}

interface FryState {
  /** The model last picked with /model, used when neither --model nor config names one. */
  lastModel?: string;
  /** The first-run picker was shown (Phase 6 §6.1); it is not shown again. */
  welcomed?: boolean;
  /** When the opt-in update check last ran. */
  lastUpdateCheck?: string;
}

function readState(path: string): FryState {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as FryState;
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function writeState(path: string, state: FryState): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // Remembering the model is a convenience; never fail over it.
  }
}

/** What to say on the demo model: the agents that are ready and the providers with a key. */
async function gettingStarted(provider: ModelProvider, agents: readonly { id: string; status: string }[]): Promise<string> {
  const ready = agents.filter((a) => a.status === "ready").map((a) => `agent/${a.id}`);
  const providers = [...new Set(provider.listModels().map((m) => m.provider))].filter((p) => p !== "demo" && p !== "agent");
  const keyed: string[] = [];
  for (const p of providers) {
    const sample = provider.listModels().find((m) => m.provider === p);
    if (sample && (await provider.isConfigured(sample))) keyed.push(p);
  }
  const parts = ["This is the offline demo model."];
  if (keyed.length > 0) parts.push(`Keys are set for ${listText(keyed)}.`);
  if (ready.length > 0) parts.push(`${ready.length === 1 ? "An agent is" : "Agents are"} ready: ${listText(ready)}.`);
  parts.push(`Open /model to choose; ${providers.length - keyed.length} more providers take a key there. Your choice is remembered.`);
  return parts.join(" ");
}

function listText(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Offline: the model that is asked for or was used last when it runs here, else the first that does. */
async function chooseHere(provider: ModelProvider, here: Record<string, string>, wanted: string | undefined, others: readonly (string | undefined)[]): Promise<{ model?: ModelInfo; notice?: string }> {
  if (wanted) return provider.resolveModel(wanted) ? { model: provider.resolveModel(wanted)! } : { notice: `"${wanted}" does not run on this computer, and Fry is in offline mode. Here: ${provider.listModels().filter((m) => here[m.provider]).map(modelRef).join(", ") || "none yet"}.` };
  const usual = others.find((o) => o !== undefined);
  for (const ref of others) {
    const model = ref ? provider.resolveModel(ref) : undefined;
    if (model && model.provider !== "demo") return { model, ...(ref !== usual ? { notice: `${usual} is not on this computer: using ${modelRef(model)}.` } : {}) };
  }
  const first = provider.listModels().find((m) => here[m.provider]);
  if (first) return { model: first, ...(usual ? { notice: `${usual} is not on this computer: using ${modelRef(first)}.` } : {}) };
  return { model: provider.resolveModel("demo")!, notice: "No model runs on this computer yet. Install Ollama (ollama.com), get a model with `ollama pull qwen3`, and start Fry again." };
}

async function chooseModel(provider: ModelProvider, wanted: string | undefined, remembered?: string): Promise<{ model?: ModelInfo; notice?: string }> {
  if (wanted) {
    const model = provider.resolveModel(wanted);
    if (!model) return { notice: `Unknown model "${wanted}". Run \`fry models\` to see the options.` };
    if (!(await provider.isConfigured(model))) {
      if (isAgentModel(model)) return { notice: `The ${model.name} agent is not installed. Open /agents (or run \`fry agents install ${model.id.split("/")[0]}\`) to install it.` };
      return { notice: `${modelRef(model)} needs an API key for ${model.provider}. Run \`fry auth set ${model.provider}\`, or use --model demo.` };
    }
    return { model };
  }
  if (remembered) {
    const model = provider.resolveModel(remembered);
    if (model && (await provider.isConfigured(model))) return { model };
  }
  for (const ref of DEFAULT_MODEL_ORDER) {
    const model = provider.resolveModel(ref);
    if (model && (await provider.isConfigured(model))) return { model };
  }
  return { model: provider.resolveModel("demo")! };
}

/**
 * One reply to stdout, for scripts and pipes. The reply text goes to stdout; tool activity
 * and errors go to stderr. With --json, every event goes to stdout as a JSON line.
 * Nobody can answer an approval prompt here, so such calls are refused with an explanation.
 */
async function headless(session: Session, text: string, json: boolean): Promise<number> {
  let failed = false;
  let endedWithNewline = true;
  let wroteText = false;
  session.subscribe((event) => {
    if (json) process.stdout.write(`${JSON.stringify(event)}\n`);
    switch (event.type) {
      case "assistant.delta":
        if (!json && event.kind === "text") {
          process.stdout.write(event.text);
          endedWithNewline = event.text.endsWith("\n");
          wroteText = true;
        }
        break;
      case "assistant.message":
        if (!json && wroteText && !endedWithNewline) {
          process.stdout.write("\n");
          endedWithNewline = true;
        }
        if (event.stopReason === "error") {
          failed = true;
          process.stderr.write(`fry: ${event.error ?? "the request failed"}\n`);
        }
        break;
      case "tool.started":
        if (!json) process.stderr.write(`· ${event.call.name} ${toolLabel(event.call.args)}\n`);
        break;
      case "tool.result":
        if (!json && event.isError) process.stderr.write(`  ✗ ${firstLine(event.content)}\n`);
        break;
      case "work.returned":
        if (!json) process.stderr.write(`↩ ${returnedLine(event.reason)}\n`);
        break;
      case "turn.proof":
        if (!json && event.line) process.stderr.write(`${event.line.text}\n`);
        break;
      case "permission.requested":
        session.respond(event.request.callId, {
          decision: "deny",
          feedback: "Fry is running non-interactively, so nobody can approve this. Do what you can without it, and say what still needs to be done.",
        });
        process.stderr.write(`  ✗ needs approval, refused in non-interactive mode: ${event.request.title} (use --mode or an allow rule such as ${event.request.suggestedRule})\n`);
        break;
      case "notice":
        process.stderr.write(`fry: ${event.text}\n`);
        break;
      default:
        break;
    }
  });
  const onSigint = () => {
    session.abort();
    session.stopHelpers();
  };
  process.once("SIGINT", onSigint);
  // A reader that stops early (`fry -p … | head`) closes the pipe: stop quietly, not with a crash.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
    session.abort();
    process.exit(0);
  });
  await session.prompt(text);
  // Helpers it started belong to the answer.
  await session.settled();
  process.off("SIGINT", onSigint);
  if (!json && !endedWithNewline) process.stdout.write("\n");
  session.close();
  return failed ? 1 : 0;
}

function toolLabel(args: Record<string, unknown>): string {
  const value = args.command ?? args.path ?? args.pattern ?? (Array.isArray(args.todos) ? `${args.todos.length} items` : "");
  return firstLine(String(value)).slice(0, 100);
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}

function listSessions(log: EventLog, cwd: string | undefined): number {
  const rows = log.listSessions({ ...(cwd ? { cwd } : {}), limit: 30 });
  if (rows.length === 0) return print(cwd ? "No sessions in this directory yet. Use --all to list every directory." : "No sessions yet.");
  const t = new Theme();
  for (const r of rows) {
    const title = r.title ?? "(no messages)";
    print(`${t.fg("accent", shortId(r.id))}  ${t.fg("muted", relativeTime(r.updatedAt).padEnd(9))}  ${t.fg("faint", modelLabel(r.model).padEnd(22))}  ${title}${cwd ? "" : t.fg("faint", `  ${r.cwd}`)}`);
  }
  return 0;
}

function replay(log: EventLog, cwd: string, id: string | undefined): number {
  const row = id ? log.findSession(id) : log.listSessions({ cwd, limit: 1 })[0];
  if (!row) return fail(id ? `No session matches "${id}".` : "No sessions in this directory yet.");
  const t = new Theme();
  const width = Math.min(process.stdout.columns || 100, 120);
  print(t.fg("faint", `Session ${shortId(row.id)} · ${row.title ?? "(untitled)"} · ${relativeTime(row.updatedAt)}`));
  for (const line of renderTranscript(t, log.events(row.id), width, { showThinking: () => false })) print(line);
  return 0;
}

function exportSession(log: EventLog, cwd: string, id: string | undefined, format: string | undefined, output: string | undefined): number {
  const row = id ? log.findSession(id) : log.listSessions({ cwd, limit: 1 })[0];
  if (!row) return fail(id ? `No session matches "${id}".` : "No sessions in this directory yet.");
  if (format && !["md", "json", "trajectory", "receipt"].includes(format)) return fail("--format must be md, json, trajectory or receipt.");
  const events = log.events(row.id);
  const text = format === "json" ? exportJsonl(events) : format === "receipt" ? receiptMarkdown(receiptOf(events, { all: true })) : format === "trajectory" ? `${JSON.stringify(exportTrajectory(row, events), null, 2)}\n` : exportMarkdown(row, events);
  if (!output) {
    process.stdout.write(text);
    return 0;
  }
  writeFileSync(resolve(output), text, { mode: 0o600 });
  return print(`Wrote ${shortId(row.id)} to ${output} (${events.length} events).`);
}

/** /gateway in the TUI: status, pairing and the Telegram token (Phase 5 §6). */
function agentsReportText(list: readonly { id: string; name: string; status: string; installHint?: string }[]): string {
  const ready = list.filter((a) => a.status === "ready").map((a) => `  ✓ ${a.id.padEnd(10)} ${a.name} · /model agent/${a.id}`);
  const rest = list.filter((a) => a.status === "installable").map((a) => `  · ${a.id.padEnd(10)} ${a.name} · ${a.installHint ?? ""}`);
  return [ready.length ? "Ready:" : "No agents are installed.", ...ready, ...(rest.length ? ["Not installed:", ...rest] : []), "", AGENTS_SAFETY_NOTE].join("\n");
}

function gatewayControl(dataDir: string, auth: AuthStore, gateway: GatewayConfig): GatewayControl {
  const access = new AccessStore(dataDir);
  return {
    status: () => {
      const s = gatewayStatus(dataDir);
      return s ? { running: true, detail: `running${s.bot ? ` as @${s.bot}` : ""}` } : { running: false, detail: telegramToken(auth) ? "not running (start: fry gateway)" : "not set up" };
    },
    pending: () => access.pending().map((p) => ({ code: p.code, name: p.name, platform: p.platform, minutesLeft: Math.max(1, Math.round((p.expires - Date.now()) / 60_000)) })),
    allowed: () => access.allowed().map((u) => ({ name: u.name, platform: u.platform, owner: u.owner === true })),
    approve: (code) => {
      const user = access.approve(code);
      return `Approved ${user.name} on ${user.platform}${user.owner ? " as the owner" : ""}. They can talk to Fry now.`;
    },
    hasToken: () => telegramToken(auth) !== undefined,
    connect: async (token) => {
      const bot = await telegramGetMe(token, gateway.telegramApiBase ? { apiBase: gateway.telegramApiBase } : {});
      auth.set("telegram", token);
      return bot.username;
    },
  };
}

async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(`${question} [y/N] `, resolve));
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

function print(text: string): number {
  process.stdout.write(`${text}\n`);
  return 0;
}

function fail(message: string): number {
  process.stderr.write(`fry: ${message}\n`);
  return 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    // Errors Fry expects (a session open elsewhere) are said plainly; others keep their stack.
    const plain = error instanceof SessionBusyError;
    process.stderr.write(`fry: ${error instanceof Error ? (plain ? error.message : (error.stack ?? error.message)) : String(error)}\n`);
    process.exit(1);
  },
);

function trustCommand(trust: TrustStore, command: "trust" | "untrust", args: string[], cwd: string): number {
  if (command === "trust" && args[0] === "list") {
    const paths = trust.list();
    return print(paths.length > 0 ? paths.join("\n") : "No trusted folders.");
  }
  const target = resolve(cwd, args[0] ?? ".");
  if (command === "trust") {
    if (target === resolve(homedir()) || target === "/") return fail("Trusting your home folder or / would trust every project. Pick the project folder.");
    trust.trust(target);
    const accepted = acceptConfigChanges(dirname(trust.file), target);
    if (accepted > 0) print(`Accepted ${accepted} file(s) changed during Fry sessions (hooks, MCP servers or scripts).`);
    return print(`Trusted ${target}. Its .fry/settings.json can now allow tools and set the permission mode.`);
  }
  if (trust.untrust(target)) return print(`No longer trusting ${target}.`);
  return print(trust.isTrusted(target) ? `${target} is not listed itself, but a trusted folder above it still covers it.` : `${target} was not trusted.`);
}
