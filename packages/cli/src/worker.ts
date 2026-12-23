import { createHash } from "node:crypto";
import { join } from "node:path";
import { Writable } from "node:stream";
import {
  ConfigWatch,
  type AgentBackendHost,
  type CommandInfo,
  type SkillInfo,
  type ModelProvider,
  builtinTools,
  Checkpoints,
  type Effort,
  type EventLog,
  type McpServerConfig,
  type ModelInfo,
  type PermissionMode,
  MemoryStore,
  Redactor,
  type SandboxConfig,
  sandboxAvailable,
  Session,
  type SessionOptions,
  type SessionRow,
  type BudgetLimits,
  type ToolServices,
  TrustStore,
  DEFAULT_QUALITY,
  changedBySession,
  executableConfigFiles,
} from "@fry/core";
import { qualityFrom, qualityOptions } from "./quality.js";
import type { AuthStore } from "./auth.js";
import { loadConfig, withProjectSettings } from "./config.js";
import { extensionsReport, loadExtensions, projectRoot, secretFiles, webTools } from "./extensions.js";
import { McpLogins } from "./mcp-logins.js";
import type { WorkflowContext } from "./workflows.js";

/**
 * What `fry acp` and `fry mcp` need from the rest of the CLI: sessions opened in any folder,
 * as if `fry` had been started there. main.ts builds the real one with createWorkerHost;
 * tests build one around a scripted provider.
 */
export interface WorkerHost {
  version: string;
  /** The folder used when a caller names none. */
  defaultCwd: string;
  /** Open a new session, or resume one when `resumeId` is set. Throws for an unknown id or model. */
  open(request: OpenRequest): Promise<WorkerSession>;
  /** A session row by id or id suffix. */
  findSession(id: string): SessionRow | undefined;
  /** Recent top-level sessions, newest first; every folder when `cwd` is absent. */
  listSessions(cwd?: string, limit?: number): SessionRow[];
  /** What a headless workflow run needs in this folder. Absent: workflows are not offered. */
  workflow?(cwd: string): Promise<{ context: WorkflowContext; model: ModelInfo; dispose(): Promise<void> }>;
}

export interface OpenRequest {
  cwd: string;
  /** `cwd` is Fry's own copy of this folder, and is trusted as far as this one is. */
  trustAs?: string;
  /** Extra MCP servers, added to the folder's own. */
  mcpServers?: Record<string, McpServerConfig>;
  /** Model reference or alias; the host's default when absent. */
  model?: string;
  /** Permission mode; the folder's configured mode (or ask) when absent. */
  mode?: PermissionMode;
  resumeId?: string;
  /** "none": the session neither sees nor saves the user's memory (chats of people other than the owner). */
  memory?: "none";
  /** Appended to the system prompt: a chat platform's note, or a scheduled run's (Phase 5 §4). */
  systemPromptAppend?: string;
  /** Tool services for this session; `jobs` also adds the schedule tool (Phase 5 §7.4). */
  services?: Partial<ToolServices>;
  budget?: BudgetLimits;
  /** Somebody can answer the model's questions here (Phase 11 §3). Not set for unattended runs. */
  questions?: boolean;
  /** Somebody follows the session, so its helpers may go on after a turn (Phase 14). */
  helpers?: boolean;
}

export interface WorkerSession {
  session: Session;
  /** The folder the session runs in. */
  cwd: string;
  /** What the folder's extensions add: `/name` commands and skills, and the /extensions report. */
  extensions: { commands: CommandInfo[]; skills: SkillInfo[]; report(): string };
  /** What /workflow and /delegate need to start runs from this session. */
  workflow: WorkflowContext;
  /** Close the session and anything opened for it (MCP servers). */
  dispose(): Promise<void>;
}

export interface WorkerHostOptions {
  paths: { config: string; data: string };
  auth: AuthStore;
  provider: ModelProvider;
  log: EventLog;
  /** Agent backends sessions may run on (`agent/<id>`). */
  agentBackends?: AgentBackendHost;
  /** The summariser role's model, for compaction. */
  summariserModel?: ModelInfo;
  /** The guardian role's model, for auto mode. */
  guardianModel?: ModelInfo;
  /** The `reviewer` role's model. */
  reviewerModel?: ModelInfo;
  /** The model sessions use when a request names none. */
  model: ModelInfo;
  effort?: Effort;
  /** A mode given on the command line; overrides the folders' configured modes. */
  mode?: PermissionMode;
  defaultCwd: string;
  version: string;
  /** Where notices go. Never stdout: it carries the protocol. Defaults to stderr. */
  notice?: (text: string) => void;
  /** Resolves `role:`, `agent/` and alias refs for workflow steps (createModelResolver). */
  resolveModel?: (ref: string) => ModelInfo | undefined;
}

/**
 * The real host: per folder it reads the config (with the folder's trust), loads its
 * extensions, adds the caller's MCP servers, and sets up checkpoints and the sandbox the
 * way main.ts does for an interactive session.
 */
export function createWorkerHost(opts: WorkerHostOptions): WorkerHost {
  const notice = opts.notice ?? ((text: string) => void process.stderr.write(`fry: ${text}\n`));
  const trust = new TrustStore(opts.paths.config);
  let sandboxCheck: Promise<{ ok: boolean; reason?: string }> | undefined;

  async function prepare(cwd: string, mcpServers: Record<string, McpServerConfig> | undefined, trustAs?: string) {
    // What a session wrote into the files that start programs waits for `fry trust` in a copy, too.
    const trusted = trustAs ? trust.isTrusted(trustAs) && !executableConfigFiles(projectRoot(trustAs)).some((f) => changedBySession(opts.paths.config, f)) : trust.isTrusted(cwd);
    const { config, ignored } = withProjectSettings(loadConfig(opts.paths.config), cwd, trusted);
    if (ignored.length > 0) notice(`${cwd}: ignored from .fry/settings.json because the folder is not trusted: ${ignored.join(", ")}.`);
    let quality = DEFAULT_QUALITY;
    try {
      quality = qualityFrom(config);
    } catch (error) {
      notice(error instanceof Error ? error.message : String(error));
    }
    const ext = loadExtensions({ ...(quality.habits ? { habits: true } : {}), cwd, configDir: opts.paths.config, trusted, version: opts.version, onNotice: notice, ...(mcpServers ? { extraMcpServers: mcpServers } : {}) });
    for (const w of ext.warnings) notice(w);
    const smallModel = config.smallModel ? opts.provider.resolveModel(config.smallModel) : undefined;
    let checkpoints: Checkpoints | undefined;
    if (config.checkpoints !== false) {
      const store = new Checkpoints({ workspace: cwd, storeDir: join(opts.paths.data, "checkpoints", createHash("sha256").update(cwd).digest("hex").slice(0, 16)) });
      if ((await store.available()).ok) checkpoints = store;
    }
    let sandbox: SandboxConfig | undefined;
    if (config.sandbox?.enabled === true) sandbox = config.sandbox;
    else if (config.sandbox?.enabled !== false) {
      sandboxCheck ??= sandboxAvailable({ network: config.sandbox?.network ?? "allowlist" });
      if ((await sandboxCheck).ok) sandbox = config.sandbox ?? {};
    }
    const effort = opts.effort ?? config.effort;
    const mode = opts.mode ?? config.mode;
    const base: Omit<SessionOptions, "model"> = {
      ...(config.exec && config.exec.backend && config.exec.backend !== "local" ? { exec: config.exec } : {}),
      log: opts.log,
      provider: opts.provider,
      cwd,
      version: opts.version,
      configDir: opts.paths.config,
      spillRoot: join(opts.paths.data, "spill"),
      redactor: new Redactor(process.env, [...opts.auth.values(), ...new McpLogins(opts.paths.config).secrets()]),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode } : {}),
      ...(config.permissions ? { rules: config.permissions } : {}),
      ...(config.maxSteps ? { maxSteps: config.maxSteps } : {}),
      ...(config.cacheRetention ? { cacheRetention: config.cacheRetention } : {}),
      ...(config.context ? { context: config.context } : {}),
      ...(config.budget ? { budget: config.budget } : {}),
      ...(smallModel ? { smallModel } : {}),
      ...(opts.summariserModel ? { summariserModel: opts.summariserModel } : {}),
      ...(opts.guardianModel ? { guardianModel: opts.guardianModel } : {}),
      ...(opts.reviewerModel ? { reviewerModel: opts.reviewerModel } : {}),
      ...(opts.agentBackends ? { agentBackends: opts.agentBackends } : {}),
      ...(checkpoints ? { checkpoints } : {}),
      ...(sandbox ? { sandbox, secretFiles: secretFiles(opts.paths.config, opts.auth.path) } : {}),
      agentSearch: true,
      tools: builtinTools({ agents: ext.agents, extra: ext.tools, memory: true, ...webTools(config, opts.auth) }),
      memory: new MemoryStore({ configDir: opts.paths.config, dataDir: opts.paths.data, cwd }),
      ...(ext.agents.length > 0 ? { agents: ext.agents } : {}),
      ...(ext.hooks ? { hooks: ext.hooks } : {}),
      // In a copy of Fry's own nobody corrects anything.
      ...qualityOptions(quality, { dataDir: opts.paths.data, cwd, ...(config.taste === false || trustAs ? { taste: false } : {}) }),
    };
    ext.mcp?.start();
    return { base, ext, trusted, config };
  }

  function workflowContext(base: Omit<SessionOptions, "model">, cwd: string, trusted: boolean, agents: WorkflowContext["agents"]): WorkflowContext {
    return {
      base,
      cwd,
      configDir: opts.paths.config,
      trusted,
      agents,
      dataDir: opts.paths.data,
      ...(opts.agentBackends ? { agentBackends: opts.agentBackends } : {}),
      ...(opts.resolveModel ? { resolveModel: opts.resolveModel } : {}),
    };
  }

  function resolveModel(ref: string | undefined): ModelInfo {
    if (!ref) return opts.model;
    const model = opts.provider.resolveModel(ref);
    if (!model) throw new Error(`Unknown model "${ref}". \`fry models\` lists them.`);
    return model;
  }

  return {
    version: opts.version,
    defaultCwd: opts.defaultCwd,
    async open(request) {
      const model = resolveModel(request.model);
      if (!(await opts.provider.isConfigured(model))) throw new Error(`${model.provider}/${model.id} needs an API key for ${model.provider}.`);
      const { base, ext, trusted, config } = await prepare(request.cwd, request.mcpServers, request.trustAs);
      const { memory: _memory, ...withoutMemory } = base;
      const options: SessionOptions = {
        ...(request.memory === "none" ? withoutMemory : base),
        model,
        ...(request.mode ? { mode: request.mode } : {}),
        ...(request.systemPromptAppend ? { systemPromptAppend: request.systemPromptAppend } : {}),
        ...(request.services ? { services: request.services } : {}),
        ...(request.budget ? { budget: request.budget } : {}),
        helpers: { ...config.helpers, background: request.helpers === true && config.helpers?.background === true, dataDir: opts.paths.data, ...(config.checks ? { checks: config.checks } : {}) },
        ...(request.questions && config.questions !== "never" ? { questions: config.questions ?? "normal" } : {}),
        ...(request.services?.jobs || request.memory === "none" ? { tools: builtinTools({ agents: ext.agents, extra: ext.tools, memory: request.memory !== "none", ...webTools(config, opts.auth), ...(request.services?.jobs ? { schedule: true } : {}) }) } : {}),
      };
      let session: Session;
      try {
        session = request.resumeId ? Session.resume(request.resumeId, options) : Session.create(options);
      } catch (error) {
        await ext.mcp?.close();
        throw error;
      }
      if (ext.mcp) ext.mcp.ask = (...form) => session.askForServer(...form);
      // Files that start programs, changed by this session, wait for `fry trust` next time.
      if (trusted) {
        const watch = new ConfigWatch(opts.paths.config, projectRoot(request.cwd));
        session.subscribe((e) => {
          if (e.type === "turn.ended" && watch.record().length > 0) session.notice("warning", "This turn changed project files that can start programs (hooks, MCP servers or scripts). They will not load again until you read them and run `fry trust` on the computer.");
        });
      }
      return {
        session,
        cwd: request.cwd,
        extensions: { commands: ext.commands, skills: ext.skills, report: () => extensionsReport(ext) },
        workflow: workflowContext(base, request.cwd, trusted, ext.agents),
        async dispose() {
          session.close();
          await ext.mcp?.close();
        },
      };
    },
    findSession: (id) => opts.log.findSession(id),
    listSessions: (cwd, limit = 20) => topLevel(opts.log, cwd, limit),
    async workflow(cwd) {
      const { base, ext, trusted } = await prepare(cwd, undefined);
      return {
        context: workflowContext(base, cwd, trusted, ext.agents),
        model: opts.model,
        dispose: async () => void (await ext.mcp?.close()),
      };
    },
  };
}

/** Sessions a person started: no subagents, no workflow runs. */
export function topLevel(log: EventLog, cwd: string | undefined, limit: number): SessionRow[] {
  return log
    .listSessions({ ...(cwd ? { cwd } : {}), limit: limit * 4 })
    .filter((r) => !r.parentId && !r.model.startsWith("workflow:"))
    .slice(0, limit);
}

/**
 * Keep stdout for protocol messages only. Returns a stream that writes to the real stdout,
 * and sends everything else written to process.stdout (console.log, a stray library) to
 * stderr. `restore` puts things back.
 */
export function protectStdout(): { out: Writable; restore(): void } {
  const stdout = process.stdout;
  const original = stdout.write.bind(stdout) as (chunk: unknown, cb?: (error?: Error | null) => void) => boolean;
  const out = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      original(chunk, (error) => callback(error ?? null));
    },
  });
  const redirected = ((chunk: unknown, encoding?: unknown, cb?: unknown) => process.stderr.write(chunk as string, encoding as BufferEncoding, cb as () => void)) as typeof stdout.write;
  stdout.write = redirected;
  return {
    out,
    restore() {
      if (stdout.write === redirected) stdout.write = original as typeof stdout.write;
    },
  };
}
