/**
 * Fry's own tools for an agent backend (Phase 8: live control through Claude Code). Tools a
 * session attached with `attachTools` (live_look, live_act, live_apps) are served to the agent
 * as an MCP server over streamable HTTP on 127.0.0.1, behind a random bearer token. Every call
 * goes back into the session, which judges it by Fry's mode, rules and gates exactly as when
 * Fry's own model calls it.
 *
 * Only what MCP needs for tools is spoken: initialize, ping, tools/list and tools/call, each
 * answered with plain JSON (the transport allows that in place of an event stream). Only a tool call
 * is answered with a stream: Claude Code gives a request up after 60 seconds without a first byte,
 * and a test run or an approval may take longer.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ToolImage } from "../provider.js";

export interface ServedTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
  /** Only reads, so the agent may call several at once. */
  readOnly?: boolean;
}

export interface ServedResult {
  content: string;
  images?: ToolImage[];
  isError: boolean;
}

export interface ToolServerHandlers {
  list(): ServedTool[];
  /** `callId`: the agent's own id for the call, when it sends one, so Fry's approval joins its card. */
  call(name: string, args: Record<string, unknown>, callId?: string): Promise<ServedResult>;
}

export interface ToolServer {
  /** The MCP endpoint, e.g. http://127.0.0.1:41234/mcp. */
  readonly url: string;
  /** Sent as `Authorization: Bearer <token>`. */
  readonly token: string;
  close(): Promise<void>;
}

/** The name the server goes by; Claude Code then calls its tools `mcp__fry__<tool>`. */
export const TOOL_SERVER_NAME = "fry";
const MAX_BODY = 4 * 1024 * 1024;
/** A sign of life this often while a tool runs. */
const ALIVE_MS = 10_000;

type Json = Record<string, unknown>;
type RpcId = string | number | null;

const reply = (id: RpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const failure = (id: RpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** MCP's input schema must be an object schema. */
function inputSchema(parameters: Record<string, unknown>): Record<string, unknown> {
  return parameters.type === "object" ? parameters : { type: "object", properties: {}, ...parameters };
}

export async function startToolServer(handlers: ToolServerHandlers, opts: { aliveMs?: number } = {}): Promise<ToolServer> {
  const token = randomBytes(32).toString("hex");

  const handle = async (message: Json): Promise<Json | undefined> => {
    const id = (message.id ?? null) as RpcId;
    const method = typeof message.method === "string" ? message.method : "";
    // Notifications (no id) and stray responses need no answer.
    if (message.id === undefined) return undefined;
    const params = (message.params as Json | undefined) ?? {};
    switch (method) {
      case "initialize":
        return reply(id, {
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: TOOL_SERVER_NAME, version: "1" },
          instructions: "Fry's own tools. Fry runs them and asks the user before actions that need it.",
        });
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: handlers.list().map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchema(t.parameters), ...(t.readOnly ? { annotations: { readOnlyHint: true } } : {}) })) });
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
        if (!handlers.list().some((t) => t.name === name)) return failure(id, -32602, `There is no tool called ${name}.`);
        const meta = (params._meta as Json | undefined) ?? {};
        const callId = typeof meta["claudecode/toolUseId"] === "string" ? (meta["claudecode/toolUseId"] as string) : undefined;
        let result: ServedResult;
        try {
          result = await handlers.call(name, args, callId);
        } catch (error) {
          result = { content: error instanceof Error ? error.message : String(error), isError: true };
        }
        const content: Json[] = [{ type: "text", text: result.content }];
        for (const image of result.images ?? []) content.push({ type: "image", data: image.data, mimeType: image.mimeType });
        return reply(id, { content, isError: result.isError });
      }
      default:
        return failure(id, -32601, `Fry does not handle ${method || "that"}.`);
    }
  };

  const respond = (res: ServerResponse, status: number, body?: unknown) => {
    if (body === undefined) {
      res.writeHead(status).end();
      return;
    }
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
  };

  const server = createServer((req, res) => {
    void (async () => {
      // A page in a browser must never reach this, even on the same machine.
      if (req.headers.origin) return respond(res, 403);
      const auth = req.headers.authorization ?? "";
      if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7), token)) return respond(res, 401);
      if ((req.url ?? "").split("?")[0] !== "/mcp") return respond(res, 404);
      if (req.method !== "POST") return respond(res, 405);
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readBody(req));
      } catch {
        return respond(res, 400, failure(null, -32700, "Not valid JSON."));
      }
      if (Array.isArray(parsed)) {
        const out = (await Promise.all(parsed.map((m) => handle((m ?? {}) as Json)))).filter((m): m is Json => m !== undefined);
        return out.length ? respond(res, 200, out) : respond(res, 202);
      }
      const message = (parsed ?? {}) as Json;
      if (message.method === "tools/call" && message.id !== undefined && String(req.headers.accept ?? "").includes("text/event-stream")) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": working\n\n");
        const alive = setInterval(() => res.write(": working\n\n"), opts.aliveMs ?? ALIVE_MS);
        try {
          res.end(`event: message\ndata: ${JSON.stringify(await handle(message))}\n\n`);
        } finally {
          clearInterval(alive);
        }
        return;
      }
      const out = await handle(message);
      return out ? respond(res, 200, out) : respond(res, 202);
    })().catch(() => {
      if (!res.headersSent) respond(res, 500);
    });
  });
  // A batch may wait minutes for the user's approval.
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
