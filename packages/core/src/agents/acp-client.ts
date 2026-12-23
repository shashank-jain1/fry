/**
 * Fry as an ACP client (Phase 4 §5.3): start an agent process, open a session in a folder,
 * send prompts and turn the agent's updates into AgentUpdates. Permission requests and
 * file access go back to the session through AgentCallbacks, where Fry's rules apply.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  type AgentApp,
  client as clientApp,
  type ClientConnection,
  type ContentBlock,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type RequestPermissionRequest,
  type SessionNotification,
  type Stream,
  type ToolCallContent,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { launchable } from "../launch.js";
import { killTree } from "../windows.js";
import { CLAUDE_MODELS, openClaudeCode } from "./claude-code.js";
import { AGENT_RECIPES } from "./setup.js";
import type { Usage } from "../provider.js";
import { diffLines } from "../tools/diff.js";
import { renderPreview } from "../tools/write.js";
import { knownAgent } from "./discovery.js";
import type {
  AgentBackendHost,
  AgentBackendSession,
  AgentCallbacks,
  AgentModelChoice,
  AgentOpenOptions,
  AgentPermissionRequest,
  AgentPromptBlock,
  AgentSpec,
  AgentStopReason,
  AgentUpdate,
} from "./types.js";

type ToolState = Extract<AgentUpdate, { type: "tool" }>;

/** How Fry reaches one agent: a process speaking ndjson on stdio, or an in-memory agent in tests. */
export interface AgentTransport {
  target: Stream | AgentApp;
  /** The last part of what the agent wrote to stderr, for error messages. */
  stderrTail(): string;
  /** Settles with a description when the agent process ends on its own. */
  exited: Promise<string>;
  /** Stop the agent and everything it started. */
  kill(): Promise<void>;
}

export type TransportFactory = (spec: AgentSpec, cwd: string) => AgentTransport;

export interface AcpHostOptions {
  /** The agents that may be opened (usually `discoverAgents(...)`). */
  agents: () => AgentSpec[];
  /** How to start an agent; defaults to spawning its command. */
  transport?: TransportFactory;
  /** Fry's version, sent as clientInfo. */
  version?: string;
  /** How long to wait for an agent to finish after session/cancel before giving up on it, in ms. */
  cancelGraceMs?: number;
}

const AUTH_REQUIRED = -32000;
const STDERR_BYTES = 8192;

/** The AgentBackendHost that speaks ACP. */
export function createAcpHost(opts: AcpHostOptions): AgentBackendHost {
  const list = () => opts.agents();
  const modelCache = new Map<string, AgentModelChoice[]>();
  const host: AgentBackendHost = {
    list,
    get: (id) => list().find((a) => a.id === id),
    async models(agentId, cwd) {
      const spec = list().find((a) => a.id === agentId);
      if (!spec || spec.status !== "ready") return [];
      if (spec.protocol === "claude-code") return CLAUDE_MODELS.map((m) => ({ ...m }));
      const cached = modelCache.get(agentId);
      if (cached) return cached;
      // The agent lists its models only in a session: open one, read them, close it.
      const signal = AbortSignal.timeout(20_000);
      const session = await host.open({
        agentId,
        cwd,
        signal,
        callbacks: {
          update: () => {},
          requestPermission: async () => undefined,
          readTextFile: async () => {
            throw new Error("Not now.");
          },
          writeTextFile: async () => {
            throw new Error("Not now.");
          },
        },
      });
      const models = session.availableModels ?? [];
      await session.close();
      modelCache.set(agentId, models);
      return models;
    },
    open: (options) => {
      const spec = list().find((a) => a.id === options.agentId);
      if (!spec) return Promise.reject(new Error(`There is no agent called "${options.agentId}". See \`fry agents\`.`));
      if (spec.protocol === "claude-code" && !opts.transport) return openClaudeCode(spec, options, opts.cancelGraceMs !== undefined ? { cancelGraceMs: opts.cancelGraceMs } : {});
      const transport = (opts.transport ?? spawnTransport)(spec, options.cwd);
      return openSession(spec, transport, options, opts);
    },
  };
  return host;
}

/** Start the agent's command with its stdio as the ACP stream. stderr is kept, not shown. */
export function spawnTransport(spec: AgentSpec, cwd: string): AgentTransport {
  const group = process.platform !== "win32";
  const { file, args, ...how } = launchable(spec.command, spec.args, { ...process.env, ...spec.env });
  const child: ChildProcess = spawn(file, args, {
    ...how,
    cwd,
    env: { ...process.env, ...spec.env },
    stdio: ["pipe", "pipe", "pipe"],
    // Its own process group, so close() stops whatever the agent started too.
    detached: group,
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_BYTES);
  });
  child.stdin?.on("error", () => {});
  let done = false;
  const exited = new Promise<string>((resolve) => {
    child.once("error", (error: NodeJS.ErrnoException) => {
      done = true;
      resolve(error.code === "ENOENT" ? `\`${spec.command}\` was not found on your PATH${spec.installHint ? `. Install it with: ${spec.installHint}` : ""}` : `Could not start \`${spec.command}\`: ${error.message}`);
    });
    child.once("exit", (code, signal) => {
      done = true;
      resolve(signal ? `${spec.name} was stopped (${signal})` : `${spec.name} exited with code ${code}`);
    });
  });
  const signalAll = (sig: NodeJS.Signals) => {
    try {
      if (group && child.pid) process.kill(-child.pid, sig);
      else killTree(child.pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Already gone.
      }
    }
  };
  return {
    target: ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>),
    stderrTail: () => stderr,
    exited,
    async kill() {
      if (done) return;
      child.stdin?.end();
      signalAll("SIGTERM");
      const timer = setTimeout(() => signalAll("SIGKILL"), 2000);
      timer.unref();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000).unref())]);
      clearTimeout(timer);
    },
  };
}

/** The message shown when an agent wants its own login first. Fry never runs the login. */
export function loginMessage(spec: Pick<AgentSpec, "id" | "name">): string {
  const setup = AGENT_RECIPES[spec.id]?.setup;
  const login = setup ? setup.command.join(" ") : knownAgent(spec.id)?.loginCommand;
  return `${spec.name} needs you to sign in first. Open /agents, pick ${spec.name} and choose "${setup?.label ?? "sign in"}"${login ? ` (or run \`${login}\` yourself)` : ""}, then try again.`;
}

function errorText(error: unknown): string {
  if (error instanceof RequestError) {
    const data = error.data as { details?: unknown; message?: unknown } | undefined;
    const detail = typeof data?.details === "string" ? data.details : typeof data?.message === "string" ? data.message : "";
    return detail && !error.message.includes(detail) ? `${error.message}: ${detail}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function tail(text: string, lines = 12): string {
  const rows = text.trim().split("\n");
  return rows.slice(-lines).join("\n");
}

async function openSession(spec: AgentSpec, transport: AgentTransport, options: AgentOpenOptions, hostOpts: AcpHostOptions): Promise<AgentBackendSession> {
  const callbacks = options.callbacks;
  const tools = new Map<string, ToolState>();
  let sessionId = "";
  let modeControl: ModeControl | undefined;
  let modelControl: ModelControl | undefined;
  /** While session/load replays history, its updates are not news. */
  let loading = false;
  let costSoFar: number | undefined;
  let turnUsage: Usage | undefined;
  let crashed: string | undefined;

  const onUpdate = (n: SessionNotification): void => {
    if (loading || (sessionId && n.sessionId !== sessionId)) return;
    for (const update of mapSessionUpdate(n.update, tools)) {
      if (update.type === "usage") {
        // usage_update carries the session's running cost; a turn's share is the difference.
        const total = update.usage.cost;
        const delta = costSoFar === undefined ? total : Math.max(total - costSoFar, 0);
        costSoFar = total;
        turnUsage = { ...(turnUsage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }), cost: (turnUsage?.cost ?? 0) + delta };
        callbacks.update({ type: "usage", usage: turnUsage });
        continue;
      }
      callbacks.update(update);
    }
  };

  const app = clientApp({ name: "fry" })
    .onNotification("session/update", ({ params }) => onUpdate(params))
    .onRequest("session/request_permission", async ({ params }) => {
      const request = permissionRequest(params, tools);
      const optionId = await callbacks.requestPermission(request);
      return optionId && params.options.some((o) => o.optionId === optionId) ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
    })
    .onRequest("fs/read_text_file", async ({ params }) => {
      try {
        return { content: await callbacks.readTextFile(params.path, params.line ?? undefined, params.limit ?? undefined) };
      } catch (error) {
        throw new RequestError(-32603, errorText(error));
      }
    })
    .onRequest("fs/write_text_file", async ({ params }) => {
      try {
        await callbacks.writeTextFile(params.path, params.content);
        return {};
      } catch (error) {
        throw new RequestError(-32603, errorText(error));
      }
    });

  let conn: ClientConnection;
  try {
    conn = app.connect(transport.target as Stream);
  } catch (error) {
    await transport.kill();
    throw new Error(`Could not connect to ${spec.name}: ${errorText(error)}`);
  }
  const exited = transport.exited.then((why) => {
    crashed = why;
    conn.close(new Error(why));
    return why;
  });
  /** The process's own account of its end, when it is ending: stdout closes a moment before exit. */
  const exitReason = async (): Promise<string | undefined> => crashed ?? Promise.race([exited, new Promise<undefined>((r) => setTimeout(() => r(undefined), 500).unref())]);
  const failed = (why: string) => {
    const err = tail(transport.stderrTail());
    return new Error(`${why}${err ? `\n${err}` : ""}`);
  };
  /** A request that also fails when the process dies. */
  const call = async <T>(p: Promise<T>): Promise<T> => {
    const died = exited.then((why) => {
      throw failed(why);
    });
    return Promise.race([p, died]);
  };
  const shutdown = async () => {
    conn.close();
    await transport.kill();
  };
  const abortOpen = () => void shutdown();
  options.signal?.addEventListener("abort", abortOpen, { once: true });

  let promptCaps: { embeddedContext?: boolean } = {};
  try {
    const init = await call(
      conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
        clientInfo: { name: "fry", version: hostOpts.version ?? "0" },
      }),
    );
    promptCaps = init.agentCapabilities?.promptCapabilities ?? {};
    if (options.resume && init.agentCapabilities?.loadSession) {
      loading = true;
      try {
        const loaded = await call(conn.agent.request("session/load", { sessionId: options.resume, cwd: options.cwd, mcpServers: [] }));
        sessionId = options.resume;
        modeControl = findModeControl(loaded);
        modelControl = findModelControl(loaded);
      } catch (error) {
        if (error instanceof RequestError && error.code === AUTH_REQUIRED) throw error;
        if (crashed) throw error;
        // The agent no longer has that session: start a new one below.
      } finally {
        loading = false;
      }
    }
    if (!sessionId) {
      const created = await call(conn.agent.request("session/new", { cwd: options.cwd, mcpServers: [] }));
      sessionId = created.sessionId;
      modeControl = findModeControl(created);
      modelControl = findModelControl(created);
    }
  } catch (error) {
    options.signal?.removeEventListener("abort", abortOpen);
    await shutdown();
    if (error instanceof RequestError && error.code === AUTH_REQUIRED) throw new Error(loginMessage(spec));
    if (options.signal?.aborted) throw new Error(`Stopped while starting ${spec.name}.`);
    const why = crashed ?? (conn.signal.aborted ? await exitReason() : undefined);
    if (why) throw failed(why);
    const err = tail(transport.stderrTail());
    throw new Error(`${spec.name} could not start a session: ${errorText(error)}${err ? `\n${err}` : ""}`);
  }
  options.signal?.removeEventListener("abort", abortOpen);
  // The agent's own model, when Fry was asked for one: set before the first prompt.
  let currentModel = modelControl?.current;
  if (options.model && modelControl) {
    const wanted = options.model;
    try {
      await conn.agent.request("session/set_config_option", { sessionId, configId: modelControl.id, value: wanted });
      currentModel = wanted;
    } catch {
      // Keep the agent's own default; the status line shows what it uses.
    }
  }

  let closed = false;
  const grace = hostOpts.cancelGraceMs ?? 5000;
  return {
    agentId: spec.id,
    agentSessionId: sessionId,
    ...(modelControl ? { availableModels: modelControl.choices.map((c) => ({ id: c.id, ...(c.name !== c.id ? { name: c.name } : {}) })) } : {}),
    async setModel(model) {
      const control = modelControl;
      if (!control || closed || crashed) return false;
      const value = model ?? control.initial;
      if (!value) return false;
      try {
        await conn.agent.request("session/set_config_option", { sessionId, configId: control.id, value });
        currentModel = value;
        return true;
      } catch {
        return false;
      }
    },
    async setReadOnly(readOnly) {
      const control = modeControl;
      if (!control || closed || crashed) return false;
      const value = readOnly ? control.readOnly : control.initial;
      if (!value) return false;
      try {
        if (control.kind === "config") await conn.agent.request("session/set_config_option", { sessionId, configId: control.id, value });
        else await conn.agent.request("session/set_mode", { sessionId, modeId: value });
        return true;
      } catch {
        return false;
      }
    },
    async prompt(content, signal) {
      if (closed) return { stopReason: "error", error: `${spec.name} is closed.` };
      if (crashed) return { stopReason: "error", error: failed(crashed).message };
      turnUsage = undefined;
      if (currentModel) callbacks.update({ type: "model", model: currentModel });
      const request = conn.agent.request("session/prompt", { sessionId, prompt: toContentBlocks(content, promptCaps.embeddedContext === true) });
      let onAbort: (() => void) | undefined;
      const cancelled = new Promise<{ stopReason: AgentStopReason }>((resolve) => {
        onAbort = () => {
          void conn.agent.notify("session/cancel", { sessionId }).catch(() => {});
          // An agent that does not answer the cancel in time is left to finish on its own.
          setTimeout(() => resolve({ stopReason: "cancelled" }), grace).unref();
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
      try {
        const result = await Promise.race([
          request.then((r) => ({ stopReason: r.stopReason as AgentStopReason, usage: promptUsage(r) })),
          cancelled,
          exited.then((why) => ({ stopReason: "error" as const, error: failed(why).message })),
        ]);
        const usage = "usage" in result && result.usage ? result.usage : turnUsage;
        const stopReason = signal?.aborted && result.stopReason !== "error" ? "cancelled" : result.stopReason;
        return { stopReason, ...(usage ? { usage } : {}), ...("error" in result && result.error ? { error: result.error } : {}) };
      } catch (error) {
        if (signal?.aborted) return { stopReason: "cancelled" };
        // A closed connection usually means the process is ending: wait a moment for its exit status.
        const why = crashed ?? (!closed && conn.signal.aborted ? await exitReason() : undefined);
        if (why) return { stopReason: "error", error: failed(why).message };
        const err = tail(transport.stderrTail(), 6);
        return { stopReason: "error", error: `${errorText(error)}${err ? `\n${err}` : ""}` };
      } finally {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      await shutdown();
    },
  };
}

// ── mapping ────────────────────────────────────────────────────

function toContentBlocks(blocks: AgentPromptBlock[], embedded: boolean): ContentBlock[] {
  const out: ContentBlock[] = [];
  for (const b of blocks) {
    if (b.type === "text") out.push({ type: "text", text: b.text });
    else if (embedded) out.push({ type: "resource", resource: { uri: b.uri, text: b.text, ...(b.mimeType ? { mimeType: b.mimeType } : {}) } });
    // Agents without embedded context get the file inline, as Fry's own models do.
    else out.push({ type: "text", text: `<file path="${b.uri.replace(/^file:\/\//, "")}">\n${b.text.replace(/\n$/, "")}\n</file>` });
  }
  return out;
}

/** Token usage from a prompt response, when the agent sends it (unstable `usage` field). */
function promptUsage(response: unknown): Usage | undefined {
  const u = (response as { usage?: { inputTokens?: unknown; outputTokens?: unknown; cachedReadTokens?: unknown; cachedWriteTokens?: unknown } } | undefined)?.usage;
  if (!u || typeof u.inputTokens !== "number" || typeof u.outputTokens !== "number") return undefined;
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  return { input: u.inputTokens, output: u.outputTokens, cacheRead: num(u.cachedReadTokens), cacheWrite: num(u.cachedWriteTokens), cost: 0 };
}

function mapContent(content: ToolCallContent[] | null | undefined): ToolState["content"] {
  if (!content) return undefined;
  const out: NonNullable<ToolState["content"]> = [];
  for (const c of content) {
    if (c.type === "diff") out.push({ type: "diff", path: c.path, ...(c.oldText != null ? { oldText: c.oldText } : {}), newText: c.newText });
    else if (c.type === "content" && c.content.type === "text") out.push({ type: "text", text: c.content.text });
    else if (c.type === "content" && c.content.type === "resource" && "text" in c.content.resource) out.push({ type: "text", text: c.content.resource.text });
  }
  return out;
}

function mapLocations(locations: { path: string; line?: number | null }[] | null | undefined): ToolState["locations"] {
  if (!locations) return undefined;
  return locations.map((l) => ({ path: l.path, ...(typeof l.line === "number" ? { line: l.line } : {}) }));
}

/** Merge a tool_call or tool_call_update into the call's state; returns a copy of the new state. */
export function mergeToolCall(tools: Map<string, ToolState>, update: ToolCallUpdate & { title?: string | null }, fresh: boolean): ToolState {
  const before = fresh ? undefined : tools.get(update.toolCallId);
  const next: ToolState = {
    type: "tool",
    callId: update.toolCallId,
    title: update.title ?? before?.title ?? "Tool call",
    kind: update.kind ?? before?.kind ?? "other",
    status: update.status ?? before?.status ?? "pending",
  };
  const locations = update.locations !== undefined && update.locations !== null ? mapLocations(update.locations) : before?.locations;
  const content = update.content !== undefined && update.content !== null ? mapContent(update.content) : before?.content;
  if (locations && locations.length > 0) next.locations = locations;
  if (content && content.length > 0) next.content = content;
  const command = next.kind === "execute" ? (commandOf(update.rawInput) ?? before?.command) : undefined;
  if (command) next.command = command;
  tools.set(next.callId, next);
  return structuredClone(next);
}

/** Map one ACP session update to Fry's agent updates. Unknown kinds map to nothing. */
export function mapSessionUpdate(update: SessionNotification["update"], tools: Map<string, ToolState>): AgentUpdate[] {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content.type === "text" && update.content.text ? [{ type: "text", delta: update.content.text }] : [];
    case "agent_thought_chunk":
      return update.content.type === "text" && update.content.text ? [{ type: "thinking", delta: update.content.text }] : [];
    case "tool_call":
      return [mergeToolCall(tools, update, true)];
    case "tool_call_update":
      return [mergeToolCall(tools, update, false)];
    case "plan":
      return [{ type: "plan", entries: update.entries.map((e) => ({ content: e.content, status: e.status, ...(e.priority ? { priority: e.priority } : {}) })) }];
    case "usage_update":
      return update.cost && update.cost.currency.toUpperCase() === "USD" ? [{ type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: update.cost.amount } }] : [];
    default:
      return [];
  }
}

/** The command an execute call will run, from its raw input, when the agent says. */
function commandOf(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== "object") return undefined;
  const r = rawInput as { command?: unknown; cmd?: unknown };
  const c = r.command ?? r.cmd;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.every((x) => typeof x === "string")) return c.join(" ");
  return undefined;
}

function permissionRequest(params: RequestPermissionRequest, tools: Map<string, ToolState>): AgentPermissionRequest {
  const state = mergeToolCall(tools, params.toolCall, false);
  const command = state.kind === "execute" ? commandOf(params.toolCall.rawInput) : undefined;
  const diffs = (state.content ?? []).flatMap((c) => (c.type === "diff" ? [c] : []));
  const detail =
    command ??
    (diffs.length > 0
      ? diffs.map((d) => `${d.path}\n${renderPreview(diffLines(d.oldText ?? "", d.newText))}`).join("\n\n")
      : (state.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n") || undefined);
  return {
    callId: state.callId,
    title: state.title,
    kind: state.kind,
    options: params.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
    ...(state.locations ? { locations: state.locations } : {}),
    ...(detail ? { detail } : {}),
  };
}

export type { AgentCallbacks };

/** How to switch an agent into its own read-only mode, found in its session/new answer. */
interface ModeControl {
  kind: "config" | "mode";
  /** The config option id, for kind "config". */
  id: string;
  readOnly: string | undefined;
  initial: string | undefined;
}

const READ_ONLY_MODE = /^(plan|read[-_ ]?only|readonly|ask|architect)$/i;

/** Agents offer modes either as ACP session modes or as a "mode" config option (opencode). */
export function findModeControl(response: unknown): ModeControl | undefined {
  const r = response as {
    modes?: { currentModeId?: string; availableModes?: { id: string; name?: string }[] } | null;
    configOptions?: { id: string; category?: string; currentValue?: unknown; options?: unknown[] }[] | null;
  };
  const option = r.configOptions?.find((o) => o.id === "mode" || o.category === "mode");
  if (option && Array.isArray(option.options)) {
    const values = option.options.flatMap((o) => {
      const v = o as { value?: unknown; id?: unknown; name?: unknown };
      const id = typeof v.value === "string" ? v.value : typeof v.id === "string" ? v.id : undefined;
      return id ? [{ id, name: typeof v.name === "string" ? v.name : id }] : [];
    });
    const readOnly = values.find((v) => READ_ONLY_MODE.test(v.id) || READ_ONLY_MODE.test(v.name))?.id;
    if (readOnly) return { kind: "config", id: option.id, readOnly, initial: typeof option.currentValue === "string" ? option.currentValue : values.find((v) => v.id !== readOnly)?.id };
  }
  const modes = r.modes?.availableModes ?? [];
  const readOnly = modes.find((m) => READ_ONLY_MODE.test(m.id) || READ_ONLY_MODE.test(m.name ?? ""))?.id;
  if (readOnly) return { kind: "mode", id: "", readOnly, initial: r.modes?.currentModeId ?? modes.find((m) => m.id !== readOnly)?.id };
  return undefined;
}

/** An agent's model setting, from the "model" config option of its session/new answer. */
interface ModelControl {
  id: string;
  current: string | undefined;
  initial: string | undefined;
  choices: { id: string; name: string }[];
}

export function findModelControl(response: unknown): ModelControl | undefined {
  const r = response as { configOptions?: { id: string; category?: string; currentValue?: unknown; options?: unknown[] }[] | null };
  const option = r.configOptions?.find((o) => o.id === "model" || o.category === "model");
  if (!option || !Array.isArray(option.options)) return undefined;
  const choices = option.options.flatMap((o) => {
    const v = o as { value?: unknown; id?: unknown; name?: unknown };
    const id = typeof v.value === "string" ? v.value : typeof v.id === "string" ? v.id : undefined;
    return id ? [{ id, name: typeof v.name === "string" ? v.name : id }] : [];
  });
  const current = typeof option.currentValue === "string" ? option.currentValue : undefined;
  return { id: option.id, current, initial: current, choices };
}
