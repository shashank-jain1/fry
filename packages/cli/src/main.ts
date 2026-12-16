#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import {
  type Effort,
  builtinTools,
  EventLog,
  exportJsonl,
  exportMarkdown,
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
  type PermissionMode,
  Redactor,
  Session,
  type SessionOptions,
  shortId,
  Checkpoints,
  type SandboxConfig,
  sandboxAvailable,
  TrustStore,
  withBuiltinAgents,
} from "@fry/core";
import { DEFAULT_MODEL_ORDER } from "@fry/providers";
import { ChatApp, type GatewayControl, modelLabel, ProcessTerminal, relativeTime, renderTranscript, Theme } from "@fry/tui";
import { runAcpServer } from "./acp-server.js";
import { AGENTS_SAFETY_NOTE, agentsCommand, createAgentHost } from "./agents.js";
import { authCommand } from "./auth-command.js";
import { memoryCommand, searchCommand } from "./memory-command.js";
import { cronCommand } from "./cron-command.js";
import { AccessStore } from "./gateway/access.js";
import { gatewayCommand, gatewayStatus, telegramToken } from "./gateway/command.js";
import { Gateway } from "./gateway/core.js";
import { TelegramAdapter, telegramGetMe } from "./gateway/telegram.js";
import type { GatewayConfig } from "./gateway/core.js";
import { AuthStore, readSecret } from "./auth.js";
import { DELEGATE_OPTIONS, DELEGATE_USAGE, delegateCommand, delegateLauncher } from "./delegate.js";
import { buildProvider, modelsCommand } from "./models.js";
import { runMcpServer } from "./mcp-server.js";
import { createWorkerHost, type WorkerHost } from "./worker.js";
import { loadConfig, withProjectSettings } from "./config.js";
import { extensionsReport, loadExtensions } from "./extensions.js";
import { type WorkflowContext, workflowCommand, workflowLauncher } from "./workflows.js";
import { desktopNotifier, watchForNotifications } from "./notify.js";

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
  fry export [id]           Write a session as Markdown (--format json for raw events, -o file)
  fry models                Models from providers with a key (--all for every provider, --refresh for models.dev)
  fry auth set <provider>   Save an API key for a provider (anthropic, google, openai, groq, …)
  fry auth add <provider>   Add another key to a provider's pool (--label name)
  fry auth list             Show saved keys (labels and last four characters)
  fry auth remove <provider> [--label name]
  fry delegate <goal>       Split a goal into tasks for agents in git worktrees; verify, then merge what passes
                            (--agents claude,opencode  --check "pnpm test"  --review  --clean)
  fry agents                Coding agents Fry can drive (--all, --refresh for the ACP registry)
  fry acp                   Run Fry as an ACP agent on stdio, for Zed, JetBrains or another manager
  fry mcp [--mode plan]     Run Fry as an MCP server on stdio (fry_run, fry_sessions, fry_workflow)
  fry trust [path]          Trust a folder: its .fry/settings.json may then allow tools and set the mode
  fry untrust [path]        Stop trusting a folder
  fry trust list            List trusted folders
  fry extensions            List skills, commands, agents, hooks and MCP servers for this folder
  fry workflow list         List workflows (project, user and built-in)
  fry workflow run <name> [key=value …]   Run a workflow; steps print as they finish
  fry workflow resume <run> Continue a stopped run without repeating finished steps
  fry workflow runs         List recent runs; \`fry workflow show <run>\` shows one

Options
  -m, --model <name>        Model, e.g. sonnet, gemini, groq/…, ollama/…, role:planner, agent/claude, demo
  -e, --effort <level>      Reasoning effort: off, low, medium, high, max
      --mode <mode>         Permissions: ask (default), auto-edit, full, plan
      --json                With -p, print events as JSON lines
      --inline              Draw below the prompt in the normal screen instead of using the whole terminal
  -P, --profile <name>      Use a separate profile: its own config, keys, memory, sessions, chats and jobs
  -h, --help                Show this help
  -v, --version             Show the version

Keys come from the environment (ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY,
OPENROUTER_API_KEY) or from \`fry auth set\`. With no key, Fry uses an offline demo model.
With -p, calls that would need approval are refused unless --mode or a rule allows them.`;

const EFFORTS = new Set(["off", "low", "medium", "high", "max"]);

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      effort: { type: "string", short: "e" },
      print: { type: "boolean", short: "p" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string", short: "r" },
      mode: { type: "string" },
      json: { type: "boolean" },
      inline: { type: "boolean" },
      label: { type: "string" },
      refresh: { type: "boolean" },
      ...DELEGATE_OPTIONS,
      all: { type: "boolean" },
      format: { type: "string" },
      output: { type: "string", short: "o" },
      input: { type: "string", short: "i", multiple: true },
      profile: { type: "string", short: "P" },
      to: { type: "string" },
      name: { type: "string" },
      cwd: { type: "string" },
      budget: { type: "string" },
      workflow: { type: "string" },
      loud: { type: "boolean" },
      "print-service": { type: "boolean" },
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
  const cwd = process.cwd();
  const [command, ...rest] = positionals;
  if (command === "profiles") {
    const names = [...new Set([...listProfiles(), ...(paths.profile ? [paths.profile] : [])])].sort();
    print(["default", ...names].map((n) => `${n === (paths.profile ?? "default") ? "*" : " "} ${n}`).join("\n"));
    return print("Use one with `fry --profile <name>` (or FRY_PROFILE). A new name creates the profile on first use.");
  }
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
  const ext = loadExtensions({ cwd, configDir: paths.config, trusted, version: FRY_VERSION, onNotice: (text) => noticeSink(text) });
  const agents = withBuiltinAgents(ext.agents);
  if (command === "extensions") {
    ext.mcp?.start();
    await ext.mcp?.ready();
    print(extensionsReport(ext));
    await ext.mcp?.close();
    return 0;
  }
  if (command === "agents") return await agentsCommand(rest, { config, dataDir: paths.data, print: (l) => void print(l), style: new Theme() });
  const agentHost = createAgentHost(config, paths.data, { version: FRY_VERSION });
  const built = await buildProvider(config, { version: FRY_VERSION, auth, dataDir: paths.data, agents: () => agentHost.list() });
  const provider = built.provider;
  const log = new EventLog(paths.db);

  try {
    if (command === "sessions") return listSessions(log, values.all ? undefined : cwd);
    if (command === "search") return searchCommand(rest, { log, print: (l) => void print(l), json: values.json ?? false });
    if (command === "memory") {
      return await memoryCommand(rest, {
        memory: new MemoryStore({ configDir: paths.config, dataDir: paths.data, cwd }),
        print: (l) => void print(l),
        ...(process.stdin.isTTY ? { confirm: askYesNo } : {}),
      });
    }
    if (command === "replay") return replay(log, cwd, rest[0]);
    if (command === "export") return exportSession(log, cwd, rest[0], values.format, values.output);
    if (command === "models") {
      return await modelsCommand({ all: values.all ?? false, refresh: values.refresh ?? false }, { pi: built.pi, dataDir: paths.data, config, resolve: built.resolve, style: new Theme(), print: (l) => void print(l) });
    }

    const effortArg = values.effort ?? config.effort;
    if (effortArg && !EFFORTS.has(effortArg)) return fail(`--effort must be one of: ${[...EFFORTS].join(", ")}`);
    const effort = effortArg as Effort | undefined;

    const modeArg = values.mode ?? config.mode;
    if (modeArg && !PERMISSION_MODES.includes(modeArg as PermissionMode)) return fail(`--mode must be one of: ${PERMISSION_MODES.join(", ")}`);
    const mode = modeArg as PermissionMode | undefined;

    const statePath = join(paths.data, "state.json");
    const remembered = readState(statePath).lastModel;
    const chosen = await chooseModel(provider, values.model ?? config.model, remembered);
    const { model } = chosen;
    if (!model) return fail(chosen.notice ?? "No model available.");

    if (command === "gateway" || command === "cron") {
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
        }));
      const gatewayConfig = config.gateway ?? {};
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
          ...(values.model || config.gateway?.model || remembered ? { defaultModel: values.model ?? config.gateway?.model ?? remembered } : {}),
          isTrusted: (p) => trust.isTrusted(p),
          memory: (dir) => new MemoryStore({ configDir: paths.config, dataDir: paths.data, cwd: dir }),
          notify: notifier,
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
          ...(values.loud ? { loud: true } : {}),
          ...(values.input ? { input: values.input } : {}),
        },
        {
          jobs,
          cwd,
          print: (l) => void print(l),
          ...(owner ? { ownerChat: owner } : {}),
          gatewayRunning: running,
          runNow: async (job) => {
            // Chat delivery needs the bot; without a token the result is shown here.
            const token = telegramToken(auth);
            const adapters = token && job.deliver !== "local" ? [new TelegramAdapter({ token, ...(gatewayConfig.telegramApiBase ? { apiBase: gatewayConfig.telegramApiBase } : {}) })] : [];
            const gateway = new Gateway({ adapters, access, host: makeHost(), jobs, dataDir: paths.data, config: gatewayConfig, notify: notifier, log: (l) => void process.stderr.write(`${l}\n`) });
            const outcome = await gateway.run(Gateway.jobTask(job, Date.now()));
            jobs.finish(job.id, { at: Date.now(), status: outcome.status, ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}), cost: outcome.cost }, Date.now());
            return outcome;
          },
        },
      );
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
        ...(values.effort ? { effort: values.effort as Effort } : {}),
        // acp: an explicit --mode applies to every session; otherwise each folder's config decides.
        ...(command === "acp" && values.mode ? { mode: values.mode as PermissionMode } : {}),
      });
      if (command === "acp") return await runAcpServer(host);
      // mcp: --mode is the widest mode callers may ask for; plan unless given.
      return await runMcpServer(host, { mode: (values.mode as PermissionMode | undefined) ?? "plan" });
    }

    const smallModel = config.smallModel ? provider.resolveModel(config.smallModel) : undefined;
    let checkpoints: Checkpoints | undefined;
    if (config.checkpoints !== false) {
      const store = new Checkpoints({ workspace: cwd, storeDir: join(paths.data, "checkpoints", createHash("sha256").update(cwd).digest("hex").slice(0, 16)) });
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
    const notices = [chosen.notice, ...built.notices, sandboxNotice, ignored.length > 0 ? `Ignored from .fry/settings.json because this folder is not trusted: ${ignored.join(", ")}. Run \`fry trust\` to allow them.` : undefined].filter(Boolean);
    const notice = notices.length > 0 ? notices.join(" ") : undefined;

    const base: Omit<SessionOptions, "model"> = {
      log,
      provider,
      cwd,
      version: FRY_VERSION,
      configDir: paths.config,
      spillRoot: join(paths.data, "spill"),
      redactor: new Redactor(process.env, auth.values()),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode } : {}),
      ...(config.permissions ? { rules: config.permissions } : {}),
      ...(config.maxSteps ? { maxSteps: config.maxSteps } : {}),
      ...(config.cacheRetention ? { cacheRetention: config.cacheRetention } : {}),
      ...(config.context ? { context: config.context } : {}),
      ...(config.budget ? { budget: config.budget } : {}),
      ...(smallModel ? { smallModel } : {}),
      ...(built.roles.summariser ? { summariserModel: built.roles.summariser } : {}),
      agentBackends: agentHost,
      ...(checkpoints ? { checkpoints } : {}),
      ...(sandbox ? { sandbox, secretFiles: [auth.path] } : {}),
      tools: builtinTools({ agents, extra: ext.tools, memory: true, schedule: true }),
      memory: new MemoryStore({ configDir: paths.config, dataDir: paths.data, cwd }),
      services: {
        jobs: {
          store: new JobStore(paths.data),
          defaults: { deliver: new AccessStore(paths.data).ownerChat() ?? "local", cwd, createdBy: "tui" },
          running: gatewayStatus(paths.data) !== undefined,
        },
      },
      agents,
      ...(ext.hooks ? { hooks: ext.hooks } : {}),
    };
    ext.mcp?.start();
    const wfContext: WorkflowContext = { base, cwd, configDir: paths.config, trusted, agents, dataDir: paths.data, agentBackends: agentHost, resolveModel: built.resolve };
    if (command === "workflow" || command === "workflows") {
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
    const watched = (session: Session): Session => {
      if (interactive && config.notify !== false) watchForNotifications(session, config.notify || {});
      return session;
    };
    const newSession = (m: ModelInfo) => watched(Session.create({ ...base, model: m }));
    const openSession = (id: string, m: ModelInfo) => watched(Session.resume(id, { ...base, model: m }));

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

    const promptText = positionals.join(" ").trim();
    if (values.print || !process.stdout.isTTY || !process.stdin.isTTY) {
      const text = promptText || (process.stdin.isTTY ? "" : await readStdin());
      if (!text) return fail("Nothing to send. Pass a prompt, or pipe one on stdin.");
      return await headless(session, text, values.json ?? false);
    }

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
      workflows: workflowLauncher(wfContext),
      delegate: delegateLauncher(wfContext, { dataDir: paths.data, ...(config.checks ? { checks: config.checks } : {}) }),
      agentsReport: () => {
        const list = agentHost.list();
        const ready = list.filter((a) => a.status === "ready").map((a) => `  ✓ ${a.id.padEnd(10)} ${a.name} · /model agent/${a.id}`);
        const rest = list.filter((a) => a.status === "installable").map((a) => `  · ${a.id.padEnd(10)} ${a.name} · ${a.installHint ?? ""}`);
        return [ready.length ? "Ready:" : "No agents are installed.", ...ready, ...(rest.length ? ["Not installed:", ...rest] : []), "", AGENTS_SAFETY_NOTE].join("\n");
      },
      agents: () => agentHost.list(),
      agentModels: async (agentId) => (await agentHost.models?.(agentId, cwd)) ?? [],
      refreshAgents: () => agentHost.refresh?.(),
      memory: new MemoryStore({ configDir: paths.config, dataDir: paths.data, cwd }),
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
    });
    noticeSink = (text) => app.showNotice("warning", text);
    const done = app.run();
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
  const onSigint = () => session.abort();
  process.once("SIGINT", onSigint);
  // A reader that stops early (`fry -p … | head`) closes the pipe: stop quietly, not with a crash.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
    session.abort();
    process.exit(0);
  });
  await session.prompt(text);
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
  if (format && format !== "md" && format !== "json") return fail("--format must be md or json.");
  const events = log.events(row.id);
  const text = format === "json" ? exportJsonl(events) : exportMarkdown(row, events);
  if (!output) {
    process.stdout.write(text);
    return 0;
  }
  writeFileSync(resolve(output), text, { mode: 0o600 });
  return print(`Wrote ${shortId(row.id)} to ${output} (${events.length} events).`);
}

/** /gateway in the TUI: status, pairing and the Telegram token (Phase 5 §6). */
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
    process.stderr.write(`fry: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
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
    return print(`Trusted ${target}. Its .fry/settings.json can now allow tools and set the permission mode.`);
  }
  if (trust.untrust(target)) return print(`No longer trusting ${target}.`);
  return print(trust.isTrusted(target) ? `${target} is not listed itself, but a trusted folder above it still covers it.` : `${target} was not trusted.`);
}
