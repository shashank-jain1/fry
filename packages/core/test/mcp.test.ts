import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { estimateTextTokens } from "../src/context/accounting.js";
import { expandEnv, type McpServerConfig, parseMcpServers } from "../src/mcp/config.js";
import { McpManager, type McpManagerOptions, renderToolResult } from "../src/mcp/manager.js";
import { checkPermission, type PermissionInput, suggestRule } from "../src/permissions.js";
import { createMcpTools } from "../src/tools/mcp.js";
import { createToolState, toolSchemas } from "../src/tools/registry.js";
import { type AnyTool, type ToolContext, ToolError } from "../src/tools/types.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
/** Fixed tools in the fixture besides the generated tool_NNN ones. */
const FIXED_TOOLS = 9;

const managers: McpManager[] = [];
const temps: string[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.close()));
});

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function fixture(env: Record<string, string> = {}, extra: Partial<McpServerConfig> = {}): McpServerConfig {
  return { command: process.execPath, args: [FIXTURE], env, ...extra } as McpServerConfig;
}

function manager(servers: Record<string, McpServerConfig>, opts: Partial<McpManagerOptions> = {}): { m: McpManager; notices: string[] } {
  const notices: string[] = [];
  const m = new McpManager(servers, { clientName: "fry-test", version: "0.0.0", cwd: process.cwd(), onNotice: (t) => notices.push(t), ...opts });
  managers.push(m);
  m.start();
  return { m, notices };
}

function ctx(signal = new AbortController().signal): ToolContext {
  const dir = mkdtempSync(join(tmpdir(), "fry-mcp-"));
  temps.push(dir);
  return { state: createToolState(dir, join(dir, "spill")), callId: "call1", signal, progress() {} };
}

function tools(m: McpManager): { search: AnyTool; call: AnyTool } {
  const list = createMcpTools(m);
  return { call: list.find((t) => t.name === "mcp_call")!, search: list.find((t) => t.name === "mcp_search")! };
}

describe("MCP config", () => {
  it("reads the .mcp.json shape and the bare map", () => {
    const wrapped = parseMcpServers(
      {
        mcpServers: {
          github: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
          sqlite: { command: "uvx", args: ["mcp-server-sqlite"], env: { LOG: "1" }, timeoutMs: 5000 },
          legacy: { type: "sse", url: "https://example.com/sse" },
        },
      },
      ".mcp.json",
    );
    expect(wrapped.warnings).toEqual([]);
    expect(wrapped.servers).toEqual({
      github: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
      sqlite: { command: "uvx", args: ["mcp-server-sqlite"], env: { LOG: "1" }, timeoutMs: 5000 },
      legacy: { type: "sse", url: "https://example.com/sse" },
    });
    const bare = parseMcpServers({ fs: { type: "stdio", command: "npx", disabled: true } }, "settings.json");
    expect(bare.servers).toEqual({ fs: { type: "stdio", command: "npx", disabled: true } });
  });

  it("skips bad entries with a warning", () => {
    const { servers, warnings } = parseMcpServers(
      {
        mcpServers: {
          "bad name": { command: "x" },
          nocmd: { args: [] },
          weird: { type: "ws", url: "ws://x" },
          badargs: { command: "x", args: "nope" },
          nourl: { type: "http" },
          ok: { command: "x" },
        },
      },
      "f.json",
    );
    expect(Object.keys(servers)).toEqual(["ok"]);
    expect(warnings).toHaveLength(5);
    expect(warnings.join("\n")).toContain('MCP server "bad name"');
    expect(warnings.join("\n")).toContain("unknown type");
    expect(parseMcpServers([], "f.json").warnings[0]).toContain("f.json");
    expect(parseMcpServers({ mcpServers: 3 }, "f.json").warnings[0]).toContain('"mcpServers" must be an object');
  });

  it("expands ${VAR} and ${VAR:-default} everywhere and warns on missing variables without leaking values", () => {
    const env = { TOKEN: "s3cret", BIN: "/usr/bin/tool", EMPTY: "" };
    const stdio = expandEnv(
      { command: "${BIN}", args: ["--db", "${DB:-./data.db}", "${EMPTY:-fallback}"], env: { KEY: "${TOKEN}", NONE: "${MISSING}" }, cwd: "${HOME_DIR:-.}" },
      env,
    );
    expect(stdio.value).toEqual({ command: "/usr/bin/tool", args: ["--db", "./data.db", "fallback"], env: { KEY: "s3cret", NONE: "" }, cwd: "." });
    expect(stdio.warnings).toEqual(["environment variable MISSING is not set; using an empty string"]);

    const http = expandEnv({ type: "http", url: "https://${HOST:-api.example.com}/mcp", headers: { Authorization: "Bearer ${TOKEN}", X: "${NOPE}" } }, env);
    expect(http.value).toEqual({ type: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer s3cret", X: "" } });
    expect(http.warnings.join(" ")).toContain("NOPE");
    expect(http.warnings.join(" ")).not.toContain("s3cret");
  });
});

describe("MCP over stdio", () => {
  it("connects, lists tools across pages and reports status", async () => {
    const { m } = manager({ fx: fixture({ TOOL_COUNT: "10", PAGE_SIZE: "4" }) });
    expect(m.status()[0]!.state).toBe("connecting");
    await m.ready();
    expect(m.status()).toEqual([{ name: "fx", state: "connected" }]);
    const list = await m.listTools();
    expect(list).toHaveLength(FIXED_TOOLS + 10);
    expect(m.status()).toEqual([{ name: "fx", state: "connected", tools: FIXED_TOOLS + 10 }]);
    expect(m.toolInfo("fx", "echo")).toMatchObject({ server: "fx", name: "echo", readOnly: true });
    expect(m.toolInfo("fx", "add")?.readOnly).toBe(false);
    expect(m.toolInfo("fx", "nope")).toBeUndefined();
  });

  it("mcp_search ranks by name and description and shows schemas", async () => {
    const { m } = manager({ fx: fixture({ TOOL_COUNT: "30" }) });
    const { search } = tools(m);
    expect(search.description).toContain("Servers: fx.");
    expect(search.description).toContain("mcp_call");

    const echo = await search.execute({ query: "echo" }, ctx());
    expect(echo.content.split("\n")[0]).toBe("fx/echo — Echo the given text back unchanged. [read-only]");
    expect(echo.content).toContain('input: {"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}');

    // "add" in a name (3) beats "add" in a description only (1).
    const add = await search.execute({ query: "add" }, ctx());
    expect(add.content.split("\n")[0]).toMatch(/^fx\/add — /);
    expect(add.content).toContain("fx/grow");

    // tool_010 matches all three words; the other pull-request tools two; "List issues"/"List calendar events" one.
    const prs = await search.execute({ query: "list pull requests" }, ctx());
    expect(prs.content.split("\n")[0]).toBe("fx/tool_010 — List pull requests for a repository. Returns a JSON summary with ids and titles.");
    expect(prs.content.split("\n")[2]).toMatch(/^fx\/tool_011 — Get pull requests/);
    expect(prs.content).toContain("[2 more matched.");
    expect(prs.details).toMatchObject({ matches: 12 });

    const all = await search.execute({ server: "fx" }, ctx());
    const lines = all.content.split("\n").filter((l) => l.startsWith("fx/"));
    expect(lines).toHaveLength(10);
    expect(lines[0]).toMatch(/^fx\/add /);
    expect(all.content).toContain(`[${FIXED_TOOLS + 30 - 10} more matched.`);

    const none = await search.execute({ query: "zebra" }, ctx());
    expect(none.content).toContain('No MCP tools match "zebra"');
    await expect(search.execute({ server: "other" }, ctx())).rejects.toThrow(/no MCP server called "other"/);
  });

  it("mcp_call runs tools, coerces and validates arguments, renders results", async () => {
    const { m } = manager({ fx: fixture() });
    const { call } = tools(m);
    const echo = await call.execute({ server: "fx", tool: "echo", arguments: { text: "hello" } }, ctx());
    expect(echo).toMatchObject({ content: "hello", isError: false, details: { server: "fx", tool: "echo" } });
    const add = await call.execute({ server: "fx", tool: "add", arguments: { a: 2, b: "3" } }, ctx());
    expect(add.content).toBe("5");

    const bad = call.execute({ server: "fx", tool: "add", arguments: { a: 2 } }, ctx());
    await expect(bad).rejects.toBeInstanceOf(ToolError);
    await expect(bad).rejects.toThrow('Invalid arguments for fx/add: missing required field "b"');
    await expect(call.execute({ server: "fx", tool: "echo", arguments: { text: 5 } }, ctx())).rejects.toThrow("text must be a string");
    await expect(call.execute({ server: "fx", tool: "nope" }, ctx())).rejects.toThrow(/There is no tool fx\/nope\. Use mcp_search/);
    await expect(call.execute({ server: "zz", tool: "echo" }, ctx())).rejects.toThrow(/no MCP server called "zz"/);

    const fail = await call.execute({ server: "fx", tool: "fail" }, ctx());
    expect(fail).toMatchObject({ content: "Something went wrong on the server.", isError: true });

    const image = await call.execute({ server: "fx", tool: "image" }, ctx());
    expect(image.content).toBe("Here is the image.\n[image: image/png, 68 bytes]\n[resource: file:///tmp/picture.png]");
    expect(image.isError).toBe(false);

    const structured = await call.execute({ server: "fx", tool: "structured" }, ctx());
    expect(JSON.parse(structured.content)).toEqual({ ok: true, items: [1, 2] });
  });

  it("describe() schedules read-only tools in the read pool", async () => {
    const { m } = manager({ fx: fixture() });
    const { call } = tools(m);
    const state = ctx().state;
    // Before the tools are listed nothing is known, so the call stays exec.
    expect(call.describe({ server: "fx", tool: "echo" }, state)).toEqual({ subject: "fx/echo", paths: [], title: "MCP fx/echo" });
    await m.listTools("fx");
    expect(call.describe({ server: "fx", tool: "echo" }, state).schedule).toBe("read");
    expect(call.describe({ server: "fx", tool: "add" }, state).schedule).toBeUndefined();
  });

  it("aborts a slow call quickly through the signal", async () => {
    const { m } = manager({ fx: fixture() });
    const { call } = tools(m);
    await m.listTools();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const t0 = Date.now();
    const out = await call.execute({ server: "fx", tool: "slow", arguments: { ms: 20_000 } }, ctx(controller.signal));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/Interrupted/);
    // The server is still usable afterwards.
    expect((await m.call("fx", "echo", { text: "still here" })).content).toBe("still here");
  });

  it("times out a call", async () => {
    const { m } = manager({ fx: fixture() }, { callTimeoutMs: 200 });
    const t0 = Date.now();
    const out = await m.call("fx", "slow", { ms: 10_000 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(out).toMatchObject({ isError: true, details: { timedOut: true } });
    expect(out.content).toBe("fx/slow timed out after 200 ms and was cancelled.");
  });

  it("a per-server timeoutMs overrides the default", async () => {
    const { m } = manager({ fx: fixture({}, { timeoutMs: 150 }) });
    expect((await m.call("fx", "slow", { ms: 5000 })).content).toMatch(/timed out after 150 ms/);
  });

  it("reports a crashed server and fails later calls clearly", async () => {
    const { m, notices } = manager({ fx: fixture() });
    await m.ready();
    const crash = await m.call("fx", "crash", {});
    expect(crash.isError).toBe(true);
    expect(crash.content).toMatch(/^Server fx is not connected: the server closed the connection/);
    const later = await m.call("fx", "echo", { text: "x" });
    expect(later.isError).toBe(true);
    expect(later.content).toMatch(/^Server fx is not connected: the server closed the connection/);
    expect(later.content).toContain("fixture: crashing now");
    expect(m.status()[0]).toMatchObject({ name: "fx", state: "failed" });
    expect(notices.filter((n) => n.includes("fx"))).toHaveLength(1);
    expect(await m.listTools()).toEqual([]);
  });

  it("marks a server with a missing command as failed, with one notice", async () => {
    const { m, notices } = manager({ ghost: { command: "fry-no-such-command-xyz" }, fx: fixture() });
    await m.ready();
    expect(m.status()).toEqual([
      { name: "fx", state: "connected" },
      { name: "ghost", state: "failed", error: "failed to start: command not found: fry-no-such-command-xyz" },
    ]);
    expect(notices).toEqual(["MCP server ghost failed to start: command not found: fry-no-such-command-xyz"]);
    const out = await m.call("ghost", "anything", {});
    expect(out).toMatchObject({ isError: true, content: "Server ghost is not connected: failed to start: command not found: fry-no-such-command-xyz" });

    // mcp_search still works and lists the failed server.
    const { search, call } = tools(m);
    const found = await search.execute({ query: "echo" }, ctx());
    expect(found.content).toContain("fx/echo");
    expect(found.content).toContain("Server ghost is failed: failed to start: command not found");
    await expect(call.execute({ server: "ghost", tool: "x" }, ctx())).rejects.toThrow("Server ghost is not connected");
  });

  it("keeps the stderr tail of a server that exits during startup", async () => {
    const { m, notices } = manager({ broken: fixture({ FAIL_START: "1" }) });
    await m.ready();
    const status = m.status()[0]!;
    expect(status.state).toBe("failed");
    expect(status.error).toContain("fatal: missing database path");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("MCP server broken failed to start");
    expect(notices[0]).toContain("missing database path");
  });

  it("does not start disabled servers", async () => {
    const { m } = manager({ off: fixture({}, { disabled: true }) });
    await m.ready();
    expect(m.status()).toEqual([{ name: "off", state: "disabled" }]);
    expect((await m.call("off", "echo", { text: "x" })).content).toBe("Server off is not connected: it is disabled in the configuration");
  });

  it("declines elicitation with a single notice", async () => {
    const { m, notices } = manager({ fx: fixture() });
    expect((await m.call("fx", "ask", {})).content).toBe("elicitation: decline");
    expect((await m.call("fx", "ask", {})).content).toBe("elicitation: decline");
    expect(notices).toEqual(["fx asked for input and was declined: nobody could answer, or it wanted a secret"]);
  });

  it("passes a server's question to the user, and the answer back", async () => {
    const { m, notices } = manager({ fx: fixture() });
    const asked: string[] = [];
    m.ask = async (server, message) => (asked.push(`${server}: ${message}`), { action: "accept", content: { name: "Ada" } });
    expect((await m.call("fx", "ask", {})).content).toBe("elicitation: accept");
    expect(asked).toEqual(["fx: What is your name?"]);
    expect(notices).toEqual([]);
  });

  it("refreshes the tool list after notifications/tools/list_changed", async () => {
    const { m } = manager({ fx: fixture() });
    expect(await m.listTools()).toHaveLength(FIXED_TOOLS);
    await m.call("fx", "grow", {});
    await waitFor(() => m.toolInfo("fx", "echo") === undefined);
    const after = await m.listTools();
    expect(after).toHaveLength(FIXED_TOOLS + 1);
    expect(m.toolInfo("fx", "extra")).toBeDefined();
  });

  it("expands ${VAR} in the server config from the manager's env", async () => {
    const { m, notices } = manager({ fx: fixture({ TOOL_COUNT: "${COUNT:-0}", OTHER: "${UNSET_THING}" }) }, { env: { COUNT: "2" } });
    expect(await m.listTools()).toHaveLength(FIXED_TOOLS + 2);
    expect(notices).toEqual(["MCP server fx: environment variable UNSET_THING is not set; using an empty string"]);
  });

  it("keeps the prompt cost constant: 100 tools cost about 150 tokens", async () => {
    const { m } = manager({ big: fixture({ TOOL_COUNT: "100" }) });
    const schemas = toolSchemas(createMcpTools(m));
    const tokens = estimateTextTokens(JSON.stringify(schemas));
    expect(tokens).toBeLessThan(1000);
    expect(tokens).toBeLessThan(300);
    const all = await m.listTools();
    expect(all).toHaveLength(FIXED_TOOLS + 100);
    // What the same tools would cost if they were all sent.
    expect(estimateTextTokens(JSON.stringify(all.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }))))).toBeGreaterThan(tokens * 10);
  });
});

describe("MCP over streamable HTTP", () => {
  let http: HttpServer | undefined;
  const seenAuth: (string | undefined)[] = [];

  afterEach(async () => {
    // Close the clients first: an open GET stream would keep the server from closing.
    await Promise.all(managers.splice(0).map((m) => m.close()));
    http?.closeAllConnections();
    await new Promise<void>((done) => (http ? http.close(() => done()) : done()));
    http = undefined;
    seenAuth.length = 0;
  });

  async function serve(token: string): Promise<string> {
    http = createServer((req, res) => {
      seenAuth.push(req.headers.authorization);
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      // Stateless: a fresh server and transport per request.
      const server = new Server({ name: "http-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: "greet",
            description: "Greet someone by name.",
            inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
            annotations: { readOnlyHint: true },
          },
        ],
      }));
      server.setRequestHandler(CallToolRequestSchema, async (request) => ({
        content: [{ type: "text", text: `Hello, ${String(request.params.arguments?.name)}!` }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      void server.connect(transport).then(() => transport.handleRequest(req, res));
    });
    await new Promise<void>((done) => http!.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(http!.address() as AddressInfo).port}/mcp`;
  }

  it("connects with headers, lists and calls tools", async () => {
    const url = await serve("tok-123");
    const { m } = manager({ remote: { type: "http", url, headers: { Authorization: "Bearer ${MCP_TEST_TOKEN}" } } }, { env: { MCP_TEST_TOKEN: "tok-123" } });
    await m.ready();
    expect(m.status()).toEqual([{ name: "remote", state: "connected" }]);
    const list = await m.listTools("remote");
    expect(list).toEqual([
      { server: "remote", name: "greet", description: "Greet someone by name.", inputSchema: expect.objectContaining({ type: "object" }), readOnly: true },
    ]);
    const { call } = tools(m);
    const out = await call.execute({ server: "remote", tool: "greet", arguments: { name: "Fry" } }, ctx());
    expect(out).toMatchObject({ content: "Hello, Fry!", isError: false });
    expect(seenAuth.length).toBeGreaterThan(0);
    expect(seenAuth.every((h) => h === "Bearer tok-123")).toBe(true);
  });

  it("fails cleanly when the server rejects the headers", async () => {
    const url = await serve("right");
    const { m, notices } = manager({ remote: { type: "http", url, headers: { Authorization: "Bearer wrong" } } });
    await m.ready();
    expect(m.status()[0]!.state).toBe("failed");
    expect(notices).toHaveLength(1);
    expect((await m.call("remote", "greet", { name: "x" })).content).toMatch(/^Server remote is not connected: failed to start/);
  });
});

describe("rendering MCP results", () => {
  it("handles embedded resources, audio and empty results", () => {
    expect(
      renderToolResult({
        content: [
          { type: "resource", resource: { uri: "file:///a.txt", text: "alpha" } },
          { type: "resource", resource: { uri: "file:///b.bin", blob: "AAAA", mimeType: "application/octet-stream" } },
          { type: "audio", data: "AAAAAA==", mimeType: "audio/wav" },
        ],
      }).text,
    ).toBe("[resource: file:///a.txt]\nalpha\n[resource: file:///b.bin, application/octet-stream, 3 bytes]\n[audio: audio/wav, 4 bytes]");
    expect(renderToolResult({ content: [] }).text).toBe("(no output)");
    expect(renderToolResult({ content: [], isError: true }).text).toBe("The tool failed and returned no message.");
    // Text wins over structured content.
    expect(renderToolResult({ content: [{ type: "text", text: "hi" }], structuredContent: { a: 1 } }).text).toBe("hi");
  });
});

describe("mcp(...) permission rules", () => {
  const root = "/work/repo";
  const mcp = (subject: string, kind: "exec" | "read" = "exec", extra: Partial<PermissionInput> = {}): PermissionInput => ({
    tool: "mcp_call",
    kind,
    subject,
    paths: [],
    root,
    ...extra,
  });

  it("matches server/tool patterns", () => {
    const rules = { allow: ["mcp(github/get_*)"], deny: ["mcp(github/delete_*)"] };
    expect(checkPermission(mcp("github/get_issue"), "ask", rules)).toMatchObject({ decision: "allow", rule: "mcp(github/get_*)" });
    expect(checkPermission(mcp("github/delete_repo"), "full", rules)).toMatchObject({ decision: "deny", rule: "mcp(github/delete_*)" });
    expect(checkPermission(mcp("github/create_issue"), "ask", rules).decision).toBe("ask");
    expect(checkPermission(mcp("sqlite/query"), "ask", { allow: ["mcp(sqlite/*)"] }).decision).toBe("allow");
    expect(checkPermission(mcp("sqlite/query"), "ask", { allow: ["mcp"] }).decision).toBe("allow");
    expect(checkPermission(mcp("sqlite/query"), "ask", { allow: ["mcp_call(sqlite/query)"] }).decision).toBe("allow");
    // An mcp rule does not match bash, and a bash rule does not match MCP.
    expect(checkPermission({ tool: "bash", kind: "exec", subject: "github/get_issue", paths: [], root }, "ask", rules).decision).toBe("ask");
    expect(checkPermission(mcp("github/get_issue"), "ask", { allow: ["bash(github/*)"] }).decision).toBe("ask");
  });

  it("follows the mode defaults for exec and read-only MCP tools", () => {
    expect(checkPermission(mcp("fx/add"), "ask", {}).decision).toBe("ask");
    expect(checkPermission(mcp("fx/add"), "auto-edit", {}).decision).toBe("ask");
    expect(checkPermission(mcp("fx/add"), "full", {}).decision).toBe("allow");
    expect(checkPermission(mcp("fx/add"), "plan", {}).decision).toBe("deny");
    // The OS sandbox does not contain an MCP server, so "sandboxed" does not loosen auto-edit.
    expect(checkPermission(mcp("fx/add", "exec", { sandboxed: true }), "auto-edit", {}).decision).toBe("ask");
    // A server named like a read-only command is still not a shell command.
    expect(checkPermission(mcp("ls/x"), "ask", {}).decision).toBe("ask");
    // Read-only tools, when the session passes the call's schedule as the kind, are allowed in every mode.
    for (const mode of ["ask", "auto-edit", "full", "plan"] as const) expect(checkPermission(mcp("fx/echo", "read"), mode, {}).decision).toBe("allow");
  });

  it("suggests an mcp rule for 'allow for this session'", () => {
    expect(suggestRule("mcp_call", "exec", "github/get_issue")).toBe("mcp(github/get_issue)");
  });
});

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}
