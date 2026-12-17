import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type CallToolResult, CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { GATE_TOOL, loadWorkflow, narrowerMode, PERMISSION_MODES, type PermissionMode, shortId, startWorkflow } from "@fry/core";
import { toolTitle } from "./acp-server.js";
import { workflowHost } from "./workflows.js";
import { protectStdout, type WorkerHost } from "./worker.js";

/**
 * Fry as an MCP server (phase 4 §6.2), for agents that speak MCP but not ACP. Nobody can
 * answer a permission prompt through MCP, so the server never asks: anything the mode and
 * rules do not allow is refused, and the result says what was refused.
 */

export interface McpServerOptions {
  /** The widest mode a caller may ask for. Defaults to plan (read-only). */
  mode?: PermissionMode;
}

const NO_APPROVAL =
  "Fry is running as an MCP tool, so nobody can approve this. Do what you can without it, and say in your reply what still needs to be done.";

const TOOLS: Tool[] = [
  {
    name: "fry_run",
    title: "Run Fry",
    description:
      "Give a task to Fry, a coding agent, and wait for it to finish. Returns Fry's final reply, the files it changed and the cost. " +
      "Runs read-only (plan mode) unless `mode` asks for more and the server allows it. Fry never asks for approval here: calls that would need it are refused, and the result lists them.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The task, as you would type it to Fry" },
        cwd: { type: "string", description: "Project folder (absolute, or relative to the server's folder)" },
        model: { type: "string", description: "Model, e.g. sonnet, opus, gemini, or provider/model-id" },
        mode: { type: "string", enum: ["plan", "ask", "auto-edit", "auto", "full"], description: "Permission mode, at most the server's --mode. Default plan" },
      },
      required: ["prompt"],
    },
    annotations: { title: "Run Fry", openWorldHint: true },
  },
  {
    name: "fry_sessions",
    title: "List Fry sessions",
    description: "List recent Fry sessions in a folder (the server's folder by default), newest first.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Project folder; \"*\" lists every folder" },
      },
    },
    annotations: { title: "List Fry sessions", readOnlyHint: true },
  },
  {
    name: "fry_workflow",
    title: "Run a Fry workflow",
    description:
      "Run a Fry workflow (from .fry/workflows, ~/.config/fry/workflows or the built-ins) to the end and return its output. Approval gates are refused unless the server runs in full mode.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Workflow name or path" },
        inputs: { type: "object", description: "Workflow inputs", additionalProperties: true },
        cwd: { type: "string", description: "Project folder (absolute, or relative to the server's folder)" },
      },
      required: ["name"],
    },
    annotations: { title: "Run a Fry workflow", openWorldHint: true },
  },
];

export function createFryMcpServer(host: WorkerHost, opts: McpServerOptions = {}): McpServer {
  return buildServer(host, opts).server;
}

function buildServer(host: WorkerHost, opts: McpServerOptions): { server: McpServer; idle(): Promise<void> } {
  const running = new Set<Promise<unknown>>();
  const serverMode = opts.mode ?? "plan";
  const server = new McpServer({ name: "fry", title: "Fry", version: host.version }, { capabilities: { tools: {} } });
  const tools = host.workflow ? TOOLS : TOOLS.filter((t) => t.name !== "fry_workflow");

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.server.setRequestHandler(CallToolRequestSchema, (request, extra): Promise<CallToolResult> => {
    const call = callTool(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>, extra.signal);
    running.add(call);
    void call.finally(() => running.delete(call));
    return call;
  });

  async function callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    try {
      switch (name) {
        case "fry_run":
          return await fryRun(host, serverMode, args, signal);
        case "fry_sessions":
          return frySessions(host, args);
        case "fry_workflow":
          if (host.workflow) return await fryWorkflow(host, serverMode, args, signal);
          return failure(`Unknown tool "${name}".`);
        default:
          return failure(`Unknown tool "${name}".`);
      }
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    server,
    async idle() {
      await Promise.allSettled([...running]);
    },
  };
}

/** Serve MCP on stdio until the client goes away. stdout carries protocol messages only. */
export async function runMcpServer(host: WorkerHost, opts: McpServerOptions & { stdin?: Readable; stdout?: Writable } = {}): Promise<number> {
  const guard = opts.stdout ? undefined : protectStdout();
  const stdin = opts.stdin ?? process.stdin;
  const transport = new StdioServerTransport(stdin, opts.stdout ?? guard!.out);
  const { server, idle } = buildServer(host, opts);
  try {
    const closed = new Promise<void>((done) => {
      transport.onclose = () => done();
      stdin.once("end", () => done());
      stdin.once("close", () => done());
    });
    await server.connect(transport);
    await closed;
    // Closing aborts tool calls still running; wait for their sessions to wind down.
    await server.close().catch(() => {});
    await idle();
    return 0;
  } finally {
    guard?.restore();
  }
}

// ── tools ───────────────────────────────────────────────────────

async function fryRun(host: WorkerHost, serverMode: PermissionMode, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) return failure("`prompt` is required.");
  const requested = args.mode === undefined ? "plan" : args.mode;
  if (typeof requested !== "string" || !PERMISSION_MODES.includes(requested as PermissionMode)) return failure(`\`mode\` must be one of: ${PERMISSION_MODES.join(", ")}.`);
  const mode = narrowerMode(requested as PermissionMode, serverMode);
  const notes: string[] = [];
  if (mode !== requested) notes.push(`Ran in ${mode} mode: this server allows at most ${serverMode} (start it with \`fry mcp --mode ${requested}\` to allow more).`);
  const cwd = folder(host, args.cwd);
  const worker = await host.open({ cwd, mode, ...(typeof args.model === "string" && args.model ? { model: args.model } : {}) });
  const { session } = worker;

  const calls = new Map<string, string>();
  const denied: string[] = [];
  const changed = new Set<string>();
  let reply = "";
  let error: string | undefined;
  let ended: string | undefined;
  const off = session.subscribe((event) => {
    switch (event.type) {
      case "tool.started":
        calls.set(event.call.id, toolTitle(event.call.name, event.call.args));
        break;
      case "permission.requested":
        session.respond(event.request.callId, { decision: "deny", feedback: NO_APPROVAL });
        break;
      case "permission.decided":
        if (event.decision === "deny") {
          const why = event.by === "user" ? "needs approval" : event.by === "mode" ? `not allowed in ${session.mode} mode` : event.by === "floor" ? "never allowed" : event.rule ? `blocked by ${event.rule}` : `refused by ${event.by}`;
          denied.push(`${calls.get(event.callId) ?? event.name} (${why})`);
        }
        break;
      case "tool.result":
        if (!event.isError && (event.name === "write" || event.name === "edit") && typeof event.details?.path === "string") changed.add(event.details.path);
        break;
      case "assistant.message": {
        const text = event.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
        if (text) reply = text;
        if (event.error) error = event.error;
        break;
      }
      case "turn.ended":
        ended = event.reason;
        break;
      case "notice":
        if (event.level !== "info") notes.push(event.text);
        break;
      default:
        break;
    }
  });
  const onAbort = () => session.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await session.prompt(prompt);
  } finally {
    signal.removeEventListener("abort", onAbort);
    off();
  }
  const cost = session.stats().total.cost;
  const sessionId = session.id;
  const model = `${session.model.provider}/${session.model.id}`;
  await worker.dispose();

  const failed = ended === "error" || (ended === undefined && !reply);
  const lines = [reply || (error ? `Fry stopped with an error: ${error}` : ended === "interrupted" ? "Fry was interrupted before it replied." : "(no reply)"), "", "---"];
  lines.push(`Session ${shortId(sessionId)} · ${mode} mode · ${model} · $${cost.toFixed(4)}${ended && ended !== "done" ? ` · ended: ${ended}` : ""}`);
  lines.push(`Files changed: ${changed.size > 0 ? [...changed].join(", ") : "none"}`);
  if (denied.length > 0) lines.push(`Refused (no one can approve over MCP): ${denied.join("; ")}`);
  for (const n of notes) lines.push(`Note: ${n}`);
  lines.push(`Continue it interactively with: fry -r ${shortId(sessionId)}`);
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: { reply, sessionId, cwd, mode, model, cost, filesChanged: [...changed], denied, ended: ended ?? null, ...(error ? { error } : {}) },
    ...(failed ? { isError: true } : {}),
  };
}

function frySessions(host: WorkerHost, args: Record<string, unknown>): CallToolResult {
  const all = args.cwd === "*";
  const cwd = all ? undefined : folder(host, args.cwd);
  const rows = host.listSessions(cwd, 30);
  const sessions = rows.map((r) => ({ id: r.id, cwd: r.cwd, title: r.title, model: r.model, updatedAt: new Date(r.updatedAt).toISOString() }));
  const text =
    rows.length === 0
      ? `No Fry sessions${cwd ? ` in ${cwd}` : ""} yet.`
      : sessions.map((s) => `${shortId(s.id)}  ${s.updatedAt}  ${s.model}  ${s.title ?? "(no messages)"}${all ? `  ${s.cwd}` : ""}`).join("\n");
  return { content: [{ type: "text", text }], structuredContent: { sessions } };
}

async function fryWorkflow(host: WorkerHost, serverMode: PermissionMode, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) return failure("`name` is required.");
  const inputs = args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs) ? (args.inputs as Record<string, unknown>) : {};
  const cwd = folder(host, args.cwd);
  const wf = await host.workflow!(cwd);
  const refused: string[] = [];
  try {
    const def = await loadWorkflow(name, { cwd, configDir: wf.context.configDir, trusted: wf.context.trusted });
    const run = startWorkflow(def, workflowHost(wf.context, wf.model, serverMode), { inputs, signal });
    const off = run.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      const r = e.request;
      if (r.tool === GATE_TOOL && serverMode === "full") {
        run.respond(r.callId, { decision: "allow-once" });
        return;
      }
      refused.push(r.tool === GATE_TOOL ? `approval gate "${r.title}" (needs \`fry mcp --mode full\`)` : `[${e.path}] ${r.title} (needs approval)`);
      run.respond(r.callId, { decision: "deny", feedback: NO_APPROVAL });
    });
    const result = await run.done.finally(off);
    const output = typeof result.output === "string" ? result.output : result.output === undefined ? "" : JSON.stringify(result.output, null, 2);
    const lines = [output || "(no output)", "", "---", `Workflow ${def.name} ${result.status}${result.error && result.error !== result.status ? `: ${result.error}` : ""} · $${result.cost.toFixed(4)} · run ${shortId(run.id)}`];
    if (refused.length > 0) lines.push(`Refused: ${refused.join("; ")}`);
    if (result.status === "stopped") lines.push(`Resume with: fry workflow resume ${shortId(run.id)}`);
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: { runId: run.id, status: result.status, output: result.output ?? null, cost: result.cost, refused, ...(result.error ? { error: result.error } : {}) },
      ...(result.status === "done" ? {} : { isError: true }),
    };
  } finally {
    await wf.dispose();
  }
}

function folder(host: WorkerHost, cwd: unknown): string {
  return typeof cwd === "string" && cwd.trim() ? resolve(host.defaultCwd, cwd.trim()) : host.defaultCwd;
}

function failure(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
