#!/usr/bin/env node
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type Effort,
  builtinTools,
  EventLog,
  exportJsonl,
  exportMarkdown,
  FRY_VERSION,
  fryPaths,
  type ModelInfo,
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
} from "@fry/core";
import { DEFAULT_MODEL_ORDER, MODEL_ALIASES, PiProvider } from "@fry/providers";
import { ChatApp, modelLabel, ProcessTerminal, relativeTime, renderTranscript, Theme } from "@fry/tui";
import { AuthStore, KEY_PROVIDERS, maskKey, readSecret } from "./auth.js";
import { loadConfig, withProjectSettings } from "./config.js";
import { extensionsReport, loadExtensions } from "./extensions.js";
import { type WorkflowContext, workflowCommand, workflowLauncher } from "./workflows.js";
import { watchForNotifications } from "./notify.js";

const USAGE = `fry ${FRY_VERSION} — coding agent and personal assistant

Usage
  fry [prompt]              Start an interactive session (optionally sending a first message)
  fry -p <prompt>           Print one reply and exit (also reads the prompt from stdin)
  fry -c                    Continue the most recent session in this directory
  fry -r <id>               Resume a session by id
  fry sessions              List recent sessions in this directory (--all for every directory)
  fry replay [id]           Print a session transcript from the log (default: most recent)
  fry export [id]           Write a session as Markdown (--format json for raw events, -o file)
  fry models                List models and whether their API key is set
  fry auth set <provider>   Save an API key (anthropic, google, openai, openrouter)
  fry auth list             Show saved keys
  fry auth remove <provider>
  fry trust [path]          Trust a folder: its .fry/settings.json may then allow tools and set the mode
  fry untrust [path]        Stop trusting a folder
  fry trust list            List trusted folders
  fry extensions            List skills, commands, agents, hooks and MCP servers for this folder
  fry workflow list         List workflows (project, user and built-in)
  fry workflow run <name> [key=value …]   Run a workflow; steps print as they finish
  fry workflow resume <run> Continue a stopped run without repeating finished steps
  fry workflow runs         List recent runs; \`fry workflow show <run>\` shows one

Options
  -m, --model <name>        Model, e.g. sonnet, opus, gemini, anthropic/claude-sonnet-5-5, demo
  -e, --effort <level>      Reasoning effort: off, low, medium, high, max
      --mode <mode>         Permissions: ask (default), auto-edit, full, plan
      --json                With -p, print events as JSON lines
      --inline              Draw below the prompt in the normal screen instead of using the whole terminal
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
      all: { type: "boolean" },
      format: { type: "string" },
      output: { type: "string", short: "o" },
      input: { type: "string", short: "i", multiple: true },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });

  if (values.help) return print(USAGE);
  if (values.version) return print(FRY_VERSION);

  const paths = fryPaths();
  const cwd = process.cwd();
  const [command, ...rest] = positionals;
  const auth = new AuthStore(paths.config);
  if (command === "auth") return await authCommand(auth, rest);

  const trust = new TrustStore(paths.config);
  if (command === "trust" || command === "untrust") return trustCommand(trust, command, rest, cwd);

  const trusted = trust.isTrusted(cwd);
  const { config, ignored } = withProjectSettings(loadConfig(paths.config), cwd, trusted);
  // MCP servers start later; until the UI exists their notices go to stderr.
  let noticeSink: (text: string) => void = (text) => void process.stderr.write(`${text}\n`);
  const ext = loadExtensions({ cwd, configDir: paths.config, trusted, version: FRY_VERSION, onNotice: (text) => noticeSink(text) });
  if (command === "extensions") {
    ext.mcp?.start();
    await ext.mcp?.ready();
    print(extensionsReport(ext));
    await ext.mcp?.close();
    return 0;
  }
  const provider = new PiProvider({ version: FRY_VERSION, apiKey: (p) => auth.get(p) });
  const log = new EventLog(paths.db);

  try {
    if (command === "sessions") return listSessions(log, values.all ? undefined : cwd);
    if (command === "replay") return replay(log, cwd, rest[0]);
    if (command === "export") return exportSession(log, cwd, rest[0], values.format, values.output);
    if (command === "models") return await listModels(provider);

    const effortArg = values.effort ?? config.effort;
    if (effortArg && !EFFORTS.has(effortArg)) return fail(`--effort must be one of: ${[...EFFORTS].join(", ")}`);
    const effort = effortArg as Effort | undefined;

    const modeArg = values.mode ?? config.mode;
    if (modeArg && !PERMISSION_MODES.includes(modeArg as PermissionMode)) return fail(`--mode must be one of: ${PERMISSION_MODES.join(", ")}`);
    const mode = modeArg as PermissionMode | undefined;

    const chosen = await chooseModel(provider, values.model ?? config.model);
    const { model } = chosen;
    if (!model) return fail(chosen.notice ?? "No model available.");

    const smallModel = config.smallModel ? provider.resolveModel(MODEL_ALIASES[config.smallModel] ?? config.smallModel) : undefined;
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

    const notices = [chosen.notice, sandboxNotice, ignored.length > 0 ? `Ignored from .fry/settings.json because this folder is not trusted: ${ignored.join(", ")}. Run \`fry trust\` to allow them.` : undefined].filter(Boolean);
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
      ...(checkpoints ? { checkpoints } : {}),
      ...(sandbox ? { sandbox, secretFiles: [auth.path] } : {}),
      tools: builtinTools({ agents: ext.agents, extra: ext.tools }),
      ...(ext.agents.length > 0 ? { agents: ext.agents } : {}),
      ...(ext.hooks ? { hooks: ext.hooks } : {}),
    };
    ext.mcp?.start();
    const wfContext: WorkflowContext = { base, cwd, configDir: paths.config, trusted, agents: ext.agents };
    if (command === "workflow" || command === "workflows") {
      return await workflowCommand(wfContext, model, mode ?? "ask", rest, values.input ?? [], print);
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

async function chooseModel(provider: PiProvider, wanted: string | undefined): Promise<{ model?: ModelInfo; notice?: string }> {
  if (wanted) {
    const model = provider.resolveModel(wanted);
    if (!model) return { notice: `Unknown model "${wanted}". Run \`fry models\` to see the options.` };
    if (!(await provider.isConfigured(model))) {
      return { notice: `${modelRef(model)} needs an API key for ${model.provider}. Run \`fry auth set ${model.provider}\`, or use --model demo.` };
    }
    return { model };
  }
  for (const ref of DEFAULT_MODEL_ORDER) {
    const model = provider.resolveModel(ref);
    if (model && (await provider.isConfigured(model))) return { model };
  }
  return {
    model: provider.resolveModel("demo")!,
    notice: "No API key found, so this is the offline demo model. Run `fry auth set anthropic` (or google) to use a real one.",
  };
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

async function authCommand(auth: AuthStore, args: string[]): Promise<number> {
  const [action, providerArg] = args;
  const provider = providerArg === "gemini" ? "google" : providerArg;
  const known = Object.keys(KEY_PROVIDERS).join(", ");
  switch (action) {
    case "set": {
      if (!provider || !KEY_PROVIDERS[provider]) return fail(`Usage: fry auth set <provider>, where provider is one of: ${known}`);
      let key: string;
      try {
        key = await readSecret(`API key for ${provider} (input hidden): `);
      } catch {
        return fail("Cancelled.");
      }
      if (!key) return fail("No key entered; nothing saved.");
      if (/\s/.test(key)) return fail("That key contains spaces; nothing saved.");
      auth.set(provider, key);
      print(`Saved the ${provider} key (${maskKey(key)}) to ${auth.path}, readable only by you.`);
      if (process.env[KEY_PROVIDERS[provider]!]) print(`Note: ${KEY_PROVIDERS[provider]} is set in your environment and takes priority.`);
      return 0;
    }
    case "list":
    case undefined: {
      const t = new Theme();
      for (const [p, envVar] of Object.entries(KEY_PROVIDERS)) {
        const stored = auth.get(p);
        const env = process.env[envVar];
        const state = env ? t.fg("success", `✓ from ${envVar}`) : stored ? t.fg("success", `✓ saved ${maskKey(stored)}`) : t.fg("faint", "· not set");
        print(`  ${p.padEnd(11)} ${state}`);
      }
      return 0;
    }
    case "remove": {
      if (!provider) return fail(`Usage: fry auth remove <provider>, where provider is one of: ${known}`);
      return auth.remove(provider) ? print(`Removed the saved ${provider} key.`) : fail(`No saved key for ${provider}.`);
    }
    default:
      return fail("Usage: fry auth set <provider> | fry auth list | fry auth remove <provider>");
  }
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

async function listModels(provider: PiProvider): Promise<number> {
  const t = new Theme();
  print(t.bold("Aliases"));
  for (const [alias, ref] of Object.entries(MODEL_ALIASES)) {
    const model = provider.resolveModel(ref);
    const ok = model ? await provider.isConfigured(model) : false;
    print(`  ${ok ? t.fg("success", "✓") : t.fg("faint", "·")} ${alias.padEnd(8)} ${t.fg("muted", ref)}`);
  }
  print("");
  print(t.bold("Providers"));
  const models = provider.listModels();
  for (const p of [...new Set(models.map((m) => m.provider))].sort()) {
    const sample = models.find((m) => m.provider === p)!;
    const ok = await provider.isConfigured(sample);
    const count = models.filter((m) => m.provider === p).length;
    print(`  ${ok ? t.fg("success", "✓ key set") : t.fg("faint", "· no key ")}  ${p.padEnd(12)} ${t.fg("faint", `${count} models`)}`);
  }
  print("");
  print(t.fg("faint", "Use any of them with --model provider/model-id."));
  return 0;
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
