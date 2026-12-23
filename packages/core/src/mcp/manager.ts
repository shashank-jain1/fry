import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { type OAuthClientProvider, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ElicitRequestSchema, ErrorCode, McpError, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ToolImage } from "../provider.js";
import { expandEnv, type McpRemoteConfig, type McpServerConfig } from "./config.js";
import { browserSignIn, loginKey, type McpLoginStore, savedLogin, SignInNeeded } from "./oauth.js";

export interface McpToolInfo {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The server annotated the tool `readOnlyHint: true`. */
  readOnly: boolean;
}

export type McpServerState = "connecting" | "connected" | "failed" | "disabled";

export interface McpServerStatus {
  name: string;
  state: McpServerState;
  /** Tools the server offers, once they have been listed. */
  tools?: number;
  error?: string;
  /** It wants the user to sign in: `fry mcp login <name>`. */
  signIn?: boolean;
}

export interface McpCallResult {
  content: string;
  isError: boolean;
  details: Record<string, unknown>;
  /** Pictures in the result, for a model that reads them. */
  images?: ToolImage[];
}

export interface McpManagerOptions {
  /** Logins to servers, made with `signIn`. */
  logins?: McpLoginStore;
  clientName: string;
  version: string;
  /** The session's working directory: stdio servers run here unless their config says otherwise. */
  cwd: string;
  /** Where `${VAR}` references are looked up. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** One-line messages for the user: a server failed, asked for input, and so on. */
  onNotice?: (text: string) => void;
  /** Default per-call timeout, ms. Default 120 000. */
  callTimeoutMs?: number;
}

const CONNECT_TIMEOUT_MS = 30_000;
const READY_CAP_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const STDERR_KEEP = 2048;
/** What models read, and how much of it goes with one result. */
const PICTURES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_PICTURE = 3 * 1024 * 1024;
const MAX_PICTURES = 4;

interface Entry {
  name: string;
  config: McpServerConfig;
  state: McpServerState;
  error?: string;
  signIn?: boolean;
  client?: Client;
  stderr: string;
  /** Settles when the connection attempt has succeeded or failed. */
  settled?: Promise<void>;
  tools?: McpToolInfo[];
  listing?: Promise<McpToolInfo[]>;
  /** Bumped when the server says its tool list changed, so a listing in flight is not cached. */
  toolsVersion: number;
  elicitNoticed: boolean;
}

/**
 * Connects to the configured MCP servers in the background and runs their tools.
 * Nothing here throws at the caller for a server problem: failures become a server state,
 * one notice, and error results from `call`.
 */
export class McpManager {
  /** Asks the user what a server wants to know. Set once a session can; until then servers are declined. */
  ask?: (server: string, message: string, schema: unknown, signal: AbortSignal) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> }>;
  private readonly entries = new Map<string, Entry>();
  private started = false;
  private closed = false;

  constructor(
    servers: Record<string, McpServerConfig>,
    private readonly opts: McpManagerOptions,
  ) {
    for (const [name, config] of Object.entries(servers)) {
      this.entries.set(name, { name, config, state: config.disabled ? "disabled" : "connecting", stderr: "", toolsVersion: 0, elicitNoticed: false });
    }
  }

  /** Start connecting to every enabled server. Returns at once; safe to call more than once. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    for (const entry of this.entries.values()) {
      if (entry.state === "disabled") continue;
      entry.settled = this.connect(entry);
    }
  }

  /**
   * Let the user sign in to a server in the browser, and keep the login. `open` is given the page
   * to show. Throws with the reason when it does not work.
   */
  async signIn(name: string, open: (page: URL) => void | Promise<void>): Promise<void> {
    const entry = this.entries.get(name);
    const store = this.opts.logins;
    if (!entry || !store) throw new Error(`there is no MCP server called "${name}"`);
    const { value: config } = expandEnv(entry.config, this.opts.env ?? process.env);
    if (!("url" in config)) throw new Error(`${name} runs on this computer and needs no sign-in`);
    if (hasAuthorization(config.headers)) throw new Error(`${name} has an Authorization header in its settings, which is used in place of a sign-in`);
    const flow = await browserSignIn(config.url, store, open);
    const client = () => new Client({ name: this.opts.clientName, version: this.opts.version });
    try {
      const transport = remoteTransport(config, flow.provider);
      const first = client();
      try {
        await first.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
        throw new Error(`${name} lets Fry in without a sign-in`);
      } catch (error) {
        if (!(error instanceof UnauthorizedError)) throw error;
        await transport.finishAuth(await flow.code);
      } finally {
        await first.close().catch(() => undefined);
      }
      flow.keep();
    } finally {
      flow.close();
    }
  }

  /** Forget the login to a server. False when there was none. */
  signOut(name: string): boolean {
    const entry = this.entries.get(name);
    if (!entry || !("url" in entry.config) || !this.opts.logins) return false;
    const key = loginKey(expandEnv(entry.config, this.opts.env ?? process.env).value.url);
    if (!this.opts.logins.get(key)) return false;
    this.opts.logins.set(key, undefined);
    return true;
  }

  /** Wait until the connection attempts (of one server, or all) have settled, at most 30 s. */
  async ready(server?: string): Promise<void> {
    this.start();
    // Signed in since, from another window: try again.
    for (const e of this.entries.values()) {
      if ((server === undefined || e.name === server) && e.state === "failed" && e.signIn && this.loggedIn(e)) {
        e.state = "connecting";
        e.error = undefined;
        e.signIn = false;
        e.settled = this.connect(e);
      }
    }
    const waits = [...this.entries.values()].filter((e) => server === undefined || e.name === server).map((e) => e.settled ?? Promise.resolve());
    let timer: NodeJS.Timeout | undefined;
    const cap = new Promise<void>((done) => {
      timer = setTimeout(done, READY_CAP_MS);
      timer.unref();
    });
    await Promise.race([Promise.all(waits), cap]);
    clearTimeout(timer);
  }

  private loggedIn(entry: Entry): boolean {
    if (!("url" in entry.config)) return false;
    const { url } = expandEnv(entry.config, this.opts.env ?? process.env).value;
    return this.opts.logins?.get(loginKey(url))?.tokens !== undefined;
  }

  serverNames(): string[] {
    return [...this.entries.keys()].sort();
  }

  status(): McpServerStatus[] {
    return this.serverNames().map((name) => {
      const e = this.entries.get(name)!;
      return {
        name,
        state: e.state,
        ...(e.tools ? { tools: e.tools.length } : {}),
        ...(e.error ? { error: e.error } : {}),
        ...(e.signIn ? { signIn: true } : {}),
      };
    });
  }

  /** The tools of one server, or of every connected server. Waits for connections first. */
  async listTools(server?: string): Promise<McpToolInfo[]> {
    await this.ready(server);
    const entries = [...this.entries.values()].filter((e) => (server === undefined || e.name === server) && e.state === "connected");
    const lists = await Promise.all(entries.map((e) => this.toolsOf(e).catch(() => [] as McpToolInfo[])));
    return lists.flat();
  }

  /** A cached tool, without waiting or asking the server. */
  toolInfo(server: string, tool: string): McpToolInfo | undefined {
    return this.entries.get(server)?.tools?.find((t) => t.name === tool);
  }

  async call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    const entry = this.entries.get(server);
    const details: Record<string, unknown> = { server, tool };
    if (!entry) return { content: `There is no MCP server called "${server}". Configured: ${this.serverNames().join(", ") || "none"}.`, isError: true, details };
    if (entry.state === "connecting" || entry.signIn) await this.ready(server);
    if (signal?.aborted) return { content: "Interrupted before the call was sent.", isError: true, details };
    const client = entry.client;
    if (entry.state !== "connected" || !client) return { content: this.notConnected(entry), isError: true, details };

    const timeout = entry.config.timeoutMs ?? this.opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    try {
      const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout, ...(signal ? { signal } : {}) });
      const rendered = renderToolResult(result as RawResult);
      return { content: rendered.text, isError: result.isError === true, details: { ...details, ...rendered.details }, ...(rendered.images.length > 0 ? { images: rendered.images } : {}) };
    } catch (error) {
      if (signal?.aborted) return { content: `Interrupted: the call to ${server}/${tool} was cancelled.`, isError: true, details: { ...details, interrupted: true } };
      if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
        return { content: `${server}/${tool} timed out after ${formatMs(timeout)} and was cancelled.`, isError: true, details: { ...details, timedOut: true } };
      }
      if ("url" in entry.config && !hasAuthorization(entry.config.headers) && this.opts.logins && wantsSignIn(error)) {
        entry.signIn = true;
        this.fail(entry, SIGN_IN(entry.name));
      }
      if (entry.state !== "connected") return { content: this.notConnected(entry), isError: true, details };
      return { content: `${server}/${tool} failed: ${errorText(error)}`, isError: true, details };
    }
  }

  /** Close every client and stop stdio servers. */
  async close(): Promise<void> {
    this.closed = true;
    const clients = [...this.entries.values()].map((e) => e.client).filter((c): c is Client => c !== undefined);
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  }

  private notConnected(entry: Entry): string {
    const reason = entry.state === "disabled" ? "it is disabled in the configuration" : entry.state === "connecting" ? "it is still starting" : (entry.error ?? "unknown error");
    return `Server ${entry.name} is not connected: ${reason}`;
  }

  private notice(text: string): void {
    try {
      this.opts.onNotice?.(text);
    } catch {
      // A broken notice sink must not break the manager.
    }
  }

  private fail(entry: Entry, message: string): void {
    if (entry.state === "failed") return;
    entry.state = "failed";
    const tail = entry.stderr.trim();
    entry.error = tail ? `${message}\n${tail}` : message;
    entry.tools = undefined;
    entry.listing = undefined;
    this.notice(`MCP server ${entry.name} ${message.startsWith("failed") ? message : `failed: ${message}`}${tail ? ` (${lastLine(tail)})` : ""}`);
  }

  private async connect(entry: Entry): Promise<void> {
    try {
      const { value: config, warnings } = expandEnv(entry.config, this.opts.env ?? process.env);
      for (const w of warnings) this.notice(`MCP server ${entry.name}: ${w}`);

      const client = new Client({ name: this.opts.clientName, version: this.opts.version }, { capabilities: { elicitation: {} } });
      client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
        const { message } = request.params;
        const schema = "requestedSchema" in request.params ? request.params.requestedSchema : undefined;
        const answer = await this.ask?.(entry.name, message, schema, extra.signal);
        if (answer && answer.action !== "decline") return answer;
        if (!entry.elicitNoticed) {
          entry.elicitNoticed = true;
          this.notice(`${entry.name} asked for input and was declined: nobody could answer, or it wanted a secret`);
        }
        return { action: "decline" as const };
      });
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        entry.toolsVersion++;
        entry.tools = undefined;
        entry.listing = undefined;
      });
      client.onclose = () => {
        if (this.closed) return;
        if (entry.state === "connected") this.fail(entry, "the server closed the connection");
      };
      entry.client = client;

      const transport = this.transport(entry, config);
      try {
        await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
      }
      if (this.closed) {
        await client.close().catch(() => undefined);
        return;
      }
      entry.state = "connected";
    } catch (error) {
      if (this.closed) return;
      if ("url" in entry.config && !hasAuthorization(entry.config.headers) && this.opts.logins && wantsSignIn(error)) {
        entry.signIn = true;
        return this.fail(entry, SIGN_IN(entry.name));
      }
      this.fail(entry, `failed to start: ${connectErrorText(error, entry.config)}`);
    }
  }

  private transport(entry: Entry, config: McpServerConfig): Transport {
    if ("url" in config) {
      const store = this.opts.logins;
      return remoteTransport(config, store && !hasAuthorization(config.headers) && this.loggedIn(entry) ? savedLogin(config.url, store) : undefined);
    }
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args ?? [],
      env: { ...getDefaultEnvironment(), ...(config.env ?? {}) },
      cwd: config.cwd ? resolve(this.opts.cwd, config.cwd) : this.opts.cwd,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      entry.stderr = (entry.stderr + chunk.toString("utf8")).slice(-STDERR_KEEP);
    });
    return transport;
  }

  private toolsOf(entry: Entry): Promise<McpToolInfo[]> {
    if (entry.tools) return Promise.resolve(entry.tools);
    if (entry.listing) return entry.listing;
    const client = entry.client!;
    const version = entry.toolsVersion;
    const listing = (async () => {
      const tools: McpToolInfo[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_TIMEOUT_MS });
        for (const t of page.tools) {
          tools.push({
            server: entry.name,
            name: t.name,
            description: (t.description ?? t.title ?? "").trim(),
            inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown>,
            readOnly: t.annotations?.readOnlyHint === true,
          });
        }
        cursor = page.nextCursor;
        // A server that repeats a cursor would loop forever.
        if (cursor !== undefined) {
          if (seen.has(cursor)) break;
          seen.add(cursor);
        }
      } while (cursor);
      return tools;
    })();
    entry.listing = listing;
    listing.then(
      (tools) => {
        if (entry.toolsVersion === version && entry.listing === listing) entry.tools = tools;
        if (entry.listing === listing) entry.listing = undefined;
      },
      () => {
        if (entry.listing === listing) entry.listing = undefined;
      },
    );
    return listing;
  }
}

const SIGN_IN = (name: string) => `it needs you to sign in. Run: fry mcp login ${name}`;

function hasAuthorization(headers: Record<string, string> | undefined): boolean {
  return Object.keys(headers ?? {}).some((h) => h.toLowerCase() === "authorization");
}

function wantsSignIn(error: unknown): boolean {
  return error instanceof UnauthorizedError || error instanceof SignInNeeded || ((error instanceof StreamableHTTPError || error instanceof SseError) && error.code === 401);
}

function remoteTransport(config: McpRemoteConfig, authProvider?: OAuthClientProvider): StreamableHTTPClientTransport | SSEClientTransport {
  const options = { ...(config.headers ? { requestInit: { headers: config.headers } } : {}), ...(authProvider ? { authProvider } : {}) };
  return config.type === "http" ? new StreamableHTTPClientTransport(new URL(config.url), options) : new SSEClientTransport(new URL(config.url), options);
}

type RawContent =
  | { type: "text"; text: string }
  | { type: "image" | "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string } }
  | { type: "resource_link"; uri: string; name?: string }
  | { type: string; [key: string]: unknown };

interface RawResult {
  content?: RawContent[];
  structuredContent?: Record<string, unknown>;
  toolResult?: unknown;
  isError?: boolean;
}

/**
 * Turn a tools/call result into text for the model: text parts joined by newlines,
 * structured content as JSON when there is no text, media and links as short notes.
 */
export function renderToolResult(result: RawResult): { text: string; details: Record<string, unknown>; images: ToolImage[] } {
  const parts: string[] = [];
  const images: ToolImage[] = [];
  let hasText = false;
  const media: { type: string; mimeType: string; bytes: number }[] = [];
  for (const raw of result.content ?? []) {
    const c = raw as Record<string, unknown>;
    switch (c.type) {
      case "text":
        parts.push(String(c.text ?? ""));
        hasText = true;
        break;
      case "image":
      case "audio": {
        const bytes = base64Bytes(String(c.data ?? ""));
        const mimeType = String(c.mimeType ?? "application/octet-stream");
        media.push({ type: c.type, mimeType, bytes });
        if (c.type === "image" && PICTURES.has(mimeType) && bytes > 0 && bytes <= MAX_PICTURE && images.length < MAX_PICTURES) images.push({ data: String(c.data).replace(/\s/g, ""), mimeType });
        parts.push(`[${c.type}: ${mimeType}, ${bytes} bytes]`);
        break;
      }
      case "resource_link":
        parts.push(`[resource: ${String(c.uri ?? "")}]`);
        break;
      case "resource": {
        const r = (c.resource ?? {}) as { uri?: string; text?: string; blob?: string; mimeType?: string };
        if (typeof r.text === "string") {
          parts.push(`[resource: ${r.uri ?? ""}]\n${r.text}`);
          hasText = true;
        } else {
          parts.push(`[resource: ${r.uri ?? ""}${r.mimeType ? `, ${r.mimeType}` : ""}, ${base64Bytes(r.blob ?? "")} bytes]`);
        }
        break;
      }
      default:
        parts.push(`[${String(c.type)} content]`);
    }
  }
  if (!hasText && result.structuredContent !== undefined) {
    parts.unshift(JSON.stringify(result.structuredContent, null, 2));
  } else if (result.content === undefined && result.toolResult !== undefined) {
    // Servers on the 2024-10-07 protocol answer with toolResult.
    parts.push(typeof result.toolResult === "string" ? result.toolResult : JSON.stringify(result.toolResult, null, 2));
  }
  const text = parts.join("\n") || (result.isError ? "The tool failed and returned no message." : "(no output)");
  const details: Record<string, unknown> = {};
  if (media.length > 0) details.media = media;
  if (result.structuredContent !== undefined) details.structuredContent = result.structuredContent;
  return { text, details, images };
}

function base64Bytes(data: string): number {
  const clean = data.replace(/\s/g, "");
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

function errorText(error: unknown): string {
  if (error instanceof McpError) return error.message.replace(/^MCP error -?\d+: /, "");
  return error instanceof Error ? error.message : String(error);
}

function connectErrorText(error: unknown, config: McpServerConfig): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (!("url" in config) && code === "ENOENT") return `command not found: ${config.command}`;
  if (!("url" in config) && code === "EACCES") return `permission denied running ${config.command}`;
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) return "the server exited during startup";
  if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) return `no answer to initialize within ${formatMs(CONNECT_TIMEOUT_MS)}`;
  return errorText(error);
}

function formatMs(ms: number): string {
  return ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
}

function lastLine(text: string): string {
  const line = text.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}
