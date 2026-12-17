import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { addNotice, applyUpdate, type ChatState, emptyState, newId, type PendingPermission, stopText } from "./state.js";

/** A connection to an ACP agent: a stream (or, in tests, an agent in this process), and how to end it. */
export interface Transport {
  stream: acp.Stream | acp.AgentApp;
  close(): void;
  /** Resolves when the agent process exits, with what it said on stderr. */
  exited?: Promise<{ code: number | null; stderr: string }>;
}

/** `fry acp` in a folder, speaking ACP on its stdin and stdout. `before` goes before "acp" (node's script). */
export function spawnFry(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env, before: string[] = []): Transport {
  const child: ChildProcess = spawn(program, [...before, "acp", ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: process.platform === "win32" });
  let stderr = "";
  child.stderr?.on("data", (b: Buffer) => {
    stderr = (stderr + b.toString()).slice(-4000);
  });
  const exited = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.on("error", (error) => resolve({ code: null, stderr: `${stderr}${error.message}` }));
    child.on("exit", (code) => resolve({ code, stderr }));
  });
  const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
  return { stream, close: () => void child.kill(), exited };
}

export interface FryClientOptions {
  cwd: string;
  connect(): Transport;
  /** The state changed: redraw. */
  onChange(state: ChatState): void;
  /** A permission request arrived (for a notification beside the card). */
  onPermission?(request: PendingPermission): void;
}

/**
 * The extension's side of ACP: one agent process, one session at a time. Prompts, answers to
 * permission requests and mode changes come from the webview; updates go back as state.
 */
export class FryClient {
  state: ChatState;
  private transport: Transport | undefined;
  private agent: acp.ClientConnection["agent"] | undefined;
  private connection: acp.ClientConnection | undefined;
  private readonly waiting = new Map<number, (answer: acp.RequestPermissionResponse) => void>();
  private disposed = false;

  constructor(private readonly opts: FryClientOptions) {
    this.state = emptyState(opts.cwd);
  }

  private changed(): void {
    if (!this.disposed) this.opts.onChange(this.state);
  }

  /** Start the agent and a session in the folder. */
  async start(): Promise<void> {
    this.state = emptyState(this.opts.cwd);
    this.changed();
    try {
      const transport = this.opts.connect();
      this.transport = transport;
      const client = acp
        .client({ name: "fry-vscode" })
        .onNotification("session/update", ({ params }) => {
          if (params.sessionId !== this.state.sessionId) return;
          applyUpdate(this.state, params.update as never);
          this.changed();
        })
        .onRequest("session/request_permission", ({ params, signal }) => this.askPermission(params, signal));
      const target = transport.stream;
      this.connection = isStream(target) ? client.connect(target) : client.connect(target);
      this.agent = this.connection.agent;
      const init = await this.agent.request("initialize", { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
      this.state.agent = init.agentInfo?.title ?? init.agentInfo?.name ?? "Fry";
      void transport.exited?.then(({ code, stderr }) => {
        // A process stopped by a restart is not news.
        if (this.disposed || this.transport !== transport) return;
        this.state.status = "failed";
        this.state.busy = false;
        addNotice(this.state, "error", `Fry stopped${code !== null ? ` (exit ${code})` : ""}.${stderr.trim() ? `\n${stderr.trim()}` : ""}\nFry: Restart the Agent starts it again.`);
        this.changed();
      });
      await this.newSession();
    } catch (error) {
      this.state.status = "failed";
      const exited = await Promise.race([this.transport?.exited, new Promise<undefined>((r) => setTimeout(() => r(undefined), 300))]);
      addNotice(this.state, "error", `Could not start Fry: ${message(error)}${exited?.stderr.trim() ? `\n${exited.stderr.trim()}` : ""}\nIs \`fry\` installed? The fry.path setting names the program.`);
      this.changed();
    }
  }

  async newSession(): Promise<void> {
    if (!this.agent) return;
    const res = await this.agent.request("session/new", { cwd: this.opts.cwd, mcpServers: [] });
    const agentName = this.state.agent;
    this.state = emptyState(this.opts.cwd);
    if (agentName) this.state.agent = agentName;
    this.state.status = "ready";
    this.state.sessionId = res.sessionId;
    if (res.modes) {
      this.state.mode = res.modes.currentModeId;
      this.state.modes = res.modes.availableModes.map((m) => ({ id: m.id, name: m.name, ...(m.description ? { description: m.description } : {}) }));
    }
    this.changed();
  }

  async prompt(text: string): Promise<void> {
    const sessionId = this.state.sessionId;
    if (!this.agent || !sessionId || !text.trim()) return;
    if (this.state.busy) {
      addNotice(this.state, "info", "Fry is still working. Stop it first, or wait.");
      return this.changed();
    }
    this.state.busy = true;
    this.state.items.push({ kind: "user", id: newId(), text });
    this.changed();
    try {
      const res = await this.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
      const note = stopText(res.stopReason);
      if (note) addNotice(this.state, res.stopReason === "cancelled" ? "info" : "warning", note);
    } catch (error) {
      addNotice(this.state, "error", message(error));
    } finally {
      this.state.busy = false;
      // A turn that ended leaves no question open.
      for (const p of this.state.permissions) this.answer(p.id, undefined);
      this.changed();
    }
  }

  cancel(): void {
    const sessionId = this.state.sessionId;
    if (this.agent && sessionId) void this.agent.notify("session/cancel", { sessionId }).catch(() => {});
  }

  async setMode(modeId: string): Promise<void> {
    const sessionId = this.state.sessionId;
    if (!this.agent || !sessionId) return;
    try {
      await this.agent.request("session/set_mode", { sessionId, modeId });
      this.state.mode = modeId;
    } catch (error) {
      addNotice(this.state, "warning", message(error));
    }
    this.changed();
  }

  /** The webview's (or a notification's) answer; undefined cancels the request. */
  answer(id: number, optionId: string | undefined): void {
    const resolve = this.waiting.get(id);
    if (!resolve) return;
    this.waiting.delete(id);
    this.state.permissions = this.state.permissions.filter((p) => p.id !== id);
    resolve(optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
    this.changed();
  }

  private askPermission(params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    const request: PendingPermission = {
      id: newId(),
      callId: params.toolCall.toolCallId,
      title: params.toolCall.title ?? this.toolTitle(params.toolCall.toolCallId) ?? "Fry asks to use a tool",
      options: params.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
    };
    return new Promise((resolve) => {
      this.waiting.set(request.id, resolve);
      this.state.permissions.push(request);
      signal.addEventListener("abort", () => this.answer(request.id, undefined), { once: true });
      this.changed();
      this.opts.onPermission?.(request);
    });
  }

  private toolTitle(callId: string): string | undefined {
    const tool = this.state.items.find((i) => i.kind === "tool" && i.callId === callId);
    return tool?.kind === "tool" ? tool.title : undefined;
  }

  async restart(): Promise<void> {
    this.stopAgent();
    await this.start();
  }

  private stopAgent(): void {
    for (const id of [...this.waiting.keys()]) this.answer(id, undefined);
    this.connection?.close();
    this.transport?.close();
    this.connection = undefined;
    this.agent = undefined;
    this.transport = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.stopAgent();
  }
}

function isStream(target: acp.Stream | acp.AgentApp): target is acp.Stream {
  return "readable" in target && "writable" in target;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
