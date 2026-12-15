#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  type Effort,
  EventLog,
  FRY_VERSION,
  fryPaths,
  type ModelInfo,
  modelRef,
  Session,
  type SessionOptions,
  shortId,
} from "@fry/core";
import { DEFAULT_MODEL_ORDER, MODEL_ALIASES, PiProvider } from "@fry/providers";
import { ChatApp, modelLabel, ProcessTerminal, relativeTime, renderTranscript, Theme } from "@fry/tui";
import { loadConfig } from "./config.js";

const USAGE = `fry ${FRY_VERSION} — coding agent and personal assistant

Usage
  fry [prompt]              Start an interactive session (optionally sending a first message)
  fry -p <prompt>           Print one reply and exit (also reads the prompt from stdin)
  fry -c                    Continue the most recent session in this directory
  fry -r <id>               Resume a session by id
  fry sessions              List recent sessions in this directory (--all for every directory)
  fry replay [id]           Print a session transcript from the log (default: most recent)
  fry models                List models and whether their API key is set

Options
  -m, --model <name>        Model, e.g. sonnet, opus, gemini, anthropic/claude-sonnet-5-5, demo
  -e, --effort <level>      Reasoning effort: off, low, medium, high, max
      --json                With -p, print events as JSON lines
  -h, --help                Show this help
  -v, --version             Show the version

Keys come from the environment: ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY.
With no key, Fry starts with an offline demo model.`;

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
      json: { type: "boolean" },
      all: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });

  if (values.help) return print(USAGE);
  if (values.version) return print(FRY_VERSION);

  const paths = fryPaths();
  const config = loadConfig(paths.config);
  const cwd = process.cwd();
  const provider = new PiProvider({ version: FRY_VERSION });
  const log = new EventLog(paths.db);
  const [command, ...rest] = positionals;

  try {
    if (command === "sessions") return listSessions(log, values.all ? undefined : cwd);
    if (command === "replay") return replay(log, cwd, rest[0]);
    if (command === "models") return await listModels(provider);

    const effortArg = values.effort ?? config.effort;
    if (effortArg && !EFFORTS.has(effortArg)) return fail(`--effort must be one of: ${[...EFFORTS].join(", ")}`);
    const effort = effortArg as Effort | undefined;

    const { model, notice } = await chooseModel(provider, values.model ?? config.model);
    if (!model) return fail(notice ?? "No model available.");

    const base: Omit<SessionOptions, "model"> = {
      log,
      provider,
      cwd,
      version: FRY_VERSION,
      ...(effort ? { effort } : {}),
      ...(config.cacheRetention ? { cacheRetention: config.cacheRetention } : {}),
    };
    const newSession = (m: ModelInfo) => Session.create({ ...base, model: m });
    const openSession = (id: string, m: ModelInfo) => Session.resume(id, { ...base, model: m });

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
    });
    const done = app.run();
    if (promptText) app.submit(promptText);
    await done;
    return 0;
  } finally {
    log.close();
  }
}

async function chooseModel(provider: PiProvider, wanted: string | undefined): Promise<{ model?: ModelInfo; notice?: string }> {
  if (wanted) {
    const model = provider.resolveModel(wanted);
    if (!model) return { notice: `Unknown model "${wanted}". Run \`fry models\` to see the options.` };
    if (!(await provider.isConfigured(model))) {
      return { notice: `${modelRef(model)} needs an API key for ${model.provider}. Set it in your environment, or use --model demo.` };
    }
    return { model };
  }
  for (const ref of DEFAULT_MODEL_ORDER) {
    const model = provider.resolveModel(ref);
    if (model && (await provider.isConfigured(model))) return { model };
  }
  return {
    model: provider.resolveModel("demo")!,
    notice: "No API key found, so this is the offline demo model. Set ANTHROPIC_API_KEY or GEMINI_API_KEY to use a real one.",
  };
}

/** One reply to stdout, for scripts and pipes. Text by default, every event as JSON with --json. */
async function headless(session: Session, text: string, json: boolean): Promise<number> {
  let failed = false;
  let endedWithNewline = true;
  session.subscribe((event) => {
    if (json) {
      process.stdout.write(`${JSON.stringify(event)}\n`);
    } else if (event.type === "assistant.delta" && event.kind === "text") {
      process.stdout.write(event.text);
      endedWithNewline = event.text.endsWith("\n");
    }
    if (event.type === "assistant.message" && event.stopReason === "error") {
      failed = true;
      process.stderr.write(`\nfry: ${event.error ?? "the request failed"}\n`);
    }
  });
  const onSigint = () => session.abort();
  process.once("SIGINT", onSigint);
  await session.prompt(text);
  process.off("SIGINT", onSigint);
  if (!json && !endedWithNewline) process.stdout.write("\n");
  session.close();
  return failed ? 1 : 0;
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
