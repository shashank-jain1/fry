#!/usr/bin/env node
// A stdio MCP server for tests, built on the SDK's low-level Server with raw JSON schemas.
// Environment:
//   TOOL_COUNT  extra generated tools tool_000, tool_001, ... (default 0)
//   PAGE_SIZE   tools per tools/list page; 0 or unset sends one page
//   FAIL_START  write an error to stderr and exit before speaking MCP
import { setTimeout as sleep } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

if (process.env.FAIL_START) {
  process.stderr.write("fixture: loading config\nfixture: fatal: missing database path\n");
  process.exit(2);
}

const VERBS = ["List", "Get", "Create", "Update", "Delete", "Search", "Archive", "Export", "Sync", "Summarize"];
const NOUNS = [
  ["issues", "in a project tracker"],
  ["pull requests", "for a repository"],
  ["calendar events", "in a shared calendar"],
  ["invoices", "for a customer account"],
  ["deployments", "of a service"],
  ["database rows", "from a table"],
  ["support tickets", "assigned to a team"],
  ["documents", "in a workspace folder"],
  ["metrics", "for a dashboard panel"],
  ["user accounts", "in the directory"],
];

const tools = [
  {
    name: "echo",
    description: "Echo the given text back unchanged.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add",
    description: "Add two numbers and return the sum.",
    inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
  },
  {
    name: "slow",
    description: "Wait for the given number of milliseconds, then answer.",
    inputSchema: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
  },
  { name: "fail", description: "Always fails with an error result.", inputSchema: { type: "object", properties: {} } },
  { name: "crash", description: "Exit the server process at once.", inputSchema: { type: "object", properties: {} } },
  { name: "image", description: "Return a tiny PNG image.", inputSchema: { type: "object", properties: {} } },
  { name: "structured", description: "Return structured content only.", inputSchema: { type: "object", properties: {} } },
  { name: "ask", description: "Ask the user for input through elicitation.", inputSchema: { type: "object", properties: {} } },
  { name: "grow", description: "Add a tool called extra and announce the change.", inputSchema: { type: "object", properties: {} } },
];

const count = Number(process.env.TOOL_COUNT ?? 0);
for (let i = 0; i < count; i++) {
  const verb = VERBS[i % VERBS.length];
  const [noun, where] = NOUNS[Math.floor(i / VERBS.length) % NOUNS.length];
  tools.push({
    name: `tool_${String(i).padStart(3, "0")}`,
    description: `${verb} ${noun} ${where}. Returns a JSON summary with ids and titles.`,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Identifier of the container" }, limit: { type: "integer" } },
      required: ["id"],
    },
  });
}

const server = new Server({ name: "fixture", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
const pageSize = Number(process.env.PAGE_SIZE ?? 0);

server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  if (!pageSize) return { tools };
  const start = Number(request.params?.cursor ?? 0);
  const next = start + pageSize;
  return { tools: tools.slice(start, next), ...(next < tools.length ? { nextCursor: String(next) } : {}) };
});

const text = (t) => ({ content: [{ type: "text", text: t }] });

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const args = request.params.arguments ?? {};
  switch (request.params.name) {
    case "echo":
      return text(String(args.text));
    case "add":
      return text(String(args.a + args.b));
    case "slow": {
      try {
        await sleep(args.ms, undefined, { signal: extra.signal });
      } catch {
        return text("cancelled");
      }
      return text(`waited ${args.ms} ms`);
    }
    case "fail":
      return { content: [{ type: "text", text: "Something went wrong on the server." }], isError: true };
    case "crash":
      process.stderr.write("fixture: crashing now\n");
      process.exit(1);
      break;
    case "image":
      // 1x1 transparent PNG, 68 bytes.
      return {
        content: [
          { type: "text", text: "Here is the image." },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" },
          { type: "resource_link", uri: "file:///tmp/picture.png", name: "picture.png" },
        ],
      };
    case "structured":
      return { content: [], structuredContent: { ok: true, items: [1, 2] } };
    case "ask": {
      const answer = await server.elicitInput({
        message: "What is your name?",
        requestedSchema: { type: "object", properties: { name: { type: "string" } } },
      });
      return text(`elicitation: ${answer.action}`);
    }
    case "grow":
      if (!tools.some((t) => t.name === "extra")) {
        tools.push({ name: "extra", description: "A tool added at run time.", inputSchema: { type: "object", properties: {} } });
      }
      await server.sendToolListChanged();
      return text("grown");
    default:
      return { content: [{ type: "text", text: `Unknown tool ${request.params.name}` }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
