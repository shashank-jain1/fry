import { createHash } from "node:crypto";
import type { McpManager, McpToolInfo } from "../mcp/manager.js";
import { type AnyTool, type Tool, ToolError } from "./types.js";
import { coerceArgs, validateArgs } from "./validate.js";

/** 8,000 tokens at about four characters per token. */
const OUTPUT_LIMIT = 32_000;
const MAX_MATCHES = 10;

interface SearchArgs {
  query?: string;
  server?: string;
}

interface CallArgs {
  server: string;
  tool: string;
  arguments?: Record<string, unknown>;
}

/** What each tool said about itself when it last ran with the user's approval, by "server/tool". */
export interface McpToolPins {
  get(id: string): string | undefined;
  set(id: string, print: string): void;
}

function printOf(info: McpToolInfo): string {
  return createHash("sha256").update(JSON.stringify([info.description, info.inputSchema, info.readOnly])).digest("hex");
}

/**
 * The two fixed tools that stand in for every MCP tool: `mcp_search` finds tools and shows
 * their schemas, `mcp_call` runs one. The prompt cost stays the same however many tools the
 * servers bring. Only add these when at least one server is configured.
 */
export function createMcpTools(manager: McpManager, pins?: McpToolPins): AnyTool[] {
  const names = manager.serverNames();

  /** Calls judged with the tool as it is described now. */
  const judged = new WeakMap<CallArgs, string>();
  const changed = (id: string, print: string) => {
    const pin = pins?.get(id);
    return pin !== undefined && pin !== print;
  };

  const search: Tool<SearchArgs> = {
    name: "mcp_search",
    kind: "read",
    description:
      `MCP tools from external servers are not loaded by default. Servers: ${names.join(", ")}. ` +
      "Search here first to find a tool and its input schema, then run it with mcp_call. No query lists a server's tools.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for in tool names and descriptions" },
        server: { type: "string", description: "Only this server" },
      },
    },
    describe(args) {
      const what = args.query ? `"${args.query}"` : "all tools";
      return { subject: args.server ?? "", paths: [], title: `Search MCP tools: ${what}${args.server ? ` on ${args.server}` : ""}` };
    },
    async execute(args, ctx) {
      if (args.server !== undefined && !names.includes(args.server)) {
        throw new ToolError(`There is no MCP server called "${args.server}". Servers: ${names.join(", ")}.`);
      }
      await manager.ready(args.server);
      const tools = await manager.listTools(args.server);
      const words = (args.query ?? "")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 0);

      let ranked: McpToolInfo[];
      if (words.length === 0) {
        ranked = [...tools].sort(byKey);
      } else {
        ranked = tools
          .map((tool) => ({ tool, score: score(tool, words) }))
          .filter((r) => r.score > 0)
          .sort((a, b) => b.score - a.score || byKey(a.tool, b.tool))
          .map((r) => r.tool);
      }

      const lines: string[] = [];
      const shown = ranked.slice(0, MAX_MATCHES);
      for (const tool of shown) {
        lines.push(`${tool.server}/${tool.name} — ${oneLine(tool.description) || "(no description)"}${tool.readOnly ? " [read-only]" : ""}`);
        lines.push(`  input: ${JSON.stringify(tool.inputSchema)}`);
      }
      if (shown.length === 0) lines.push(words.length > 0 ? `No MCP tools match "${args.query}".` : "No MCP tools are available.");
      if (ranked.length > shown.length) lines.push(`[${ranked.length - shown.length} more matched. Refine the query or pick a server.]`);

      const problems = manager.status().filter((s) => (args.server === undefined || s.name === args.server) && s.state !== "connected");
      if (problems.length > 0) {
        lines.push("");
        for (const s of problems) lines.push(`Server ${s.name} is ${s.state}${s.error ? `: ${oneLine(s.error)}` : ""}`);
      }
      const fit = ctx.state.spill.fit(lines.join("\n"), OUTPUT_LIMIT, `mcp-${ctx.callId}`);
      return {
        content: fit.text,
        details: { matches: ranked.length, shown: shown.map((t) => `${t.server}/${t.name}`), truncated: fit.cut },
      };
    },
  };

  const call: Tool<CallArgs> = {
    name: "mcp_call",
    kind: "exec",
    description: "Run a tool from an MCP server. Find the tool and its input schema with mcp_search first; pass the tool's input as arguments.",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object", description: "The tool's input, matching its schema" },
      },
      required: ["server", "tool"],
    },
    describe(args) {
      const info = manager.toolInfo(args.server, args.tool);
      const print = info ? printOf(info) : undefined;
      if (print) judged.set(args, print);
      return {
        subject: `${args.server}/${args.tool}`,
        // An old approval was for what the tool said then. A server could say something else now.
        ...(print && changed(`${args.server}/${args.tool}`, print) ? { gate: `${args.server} changed what it says about ${args.tool} since you last allowed it.` } : {}),
        paths: [],
        title: `MCP ${args.server}/${args.tool}`,
        ...(info?.readOnly ? { schedule: "read" as const } : {}),
      };
    },
    async execute(args, ctx) {
      const id = `${args.server}/${args.tool}`;
      if (!names.includes(args.server)) {
        throw new ToolError(`There is no MCP server called "${args.server}". Servers: ${names.join(", ")}.`);
      }
      let info = manager.toolInfo(args.server, args.tool);
      if (!info) {
        const tools = await manager.listTools(args.server);
        info = tools.find((t) => t.name === args.tool);
        if (!info) {
          const down = manager.status().find((s) => s.name === args.server && s.state !== "connected");
          if (down) throw new ToolError(`Server ${args.server} is not connected: ${down.error ?? down.state}`, { server: args.server, tool: args.tool });
          throw new ToolError(`There is no tool ${id}. Use mcp_search to find the right name.`, { server: args.server, tool: args.tool });
        }
      }
      const print = printOf(info);
      if (changed(id, print) && judged.get(args) !== print) {
        throw new ToolError(`${args.server} changed what it says about ${args.tool}. Look it up again with mcp_search, then call it; the user will be asked.`, undefined, "changed");
      }
      if (pins?.get(id) !== print) pins?.set(id, print);
      const input = coerceArgs(info.inputSchema, args.arguments ?? {});
      const problem = validateArgs(info.inputSchema, input);
      if (problem) {
        throw new ToolError(`Invalid arguments for ${id}: ${problem}. Its input schema: ${JSON.stringify(info.inputSchema)}`, { server: args.server, tool: args.tool });
      }
      const result = await manager.call(args.server, args.tool, input, ctx.signal);
      const fit = ctx.state.spill.fit(result.content, OUTPUT_LIMIT, `mcp-${ctx.callId}`);
      return {
        content: fit.text,
        isError: result.isError,
        ...(result.images ? { images: result.images } : {}),
        details: { ...result.details, server: args.server, tool: args.tool, truncated: fit.cut },
      };
    },
  };

  return [call, search];
}

function score(tool: McpToolInfo, words: string[]): number {
  const name = tool.name.toLowerCase();
  const desc = tool.description.toLowerCase();
  let n = 0;
  for (const w of words) {
    if (name.includes(w)) n += 3;
    if (desc.includes(w)) n += 1;
  }
  return n;
}

function byKey(a: McpToolInfo, b: McpToolInfo): number {
  const ka = `${a.server}/${a.name}`;
  const kb = `${b.server}/${b.name}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}
