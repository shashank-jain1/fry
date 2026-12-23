import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { McpLogin, McpLoginStore, McpManager, McpToolPins } from "@fry/core";

/** The file with logins to MCP servers. Kept from commands and models like the API keys. */
export const mcpLoginsPath = (configDir: string): string => join(configDir, "mcp-auth.json");

function readMap<T>(path: string): Record<string, T> {
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, T>) : {};
  } catch {
    return {};
  }
}

function writeMap(path: string, map: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Logins made with `fry mcp login`, by server address, readable only by the user (mode 0600). */
export class McpLogins implements McpLoginStore {
  private readonly path: string;

  constructor(configDir: string) {
    this.path = mcpLoginsPath(configDir);
  }

  get(url: string): McpLogin | undefined {
    const all = readMap<McpLogin>(this.path);
    return Object.hasOwn(all, url) ? all[url] : undefined;
  }

  set(url: string, login: McpLogin | undefined): void {
    const all = readMap<McpLogin>(this.path);
    if (login) all[url] = login;
    else delete all[url];
    writeMap(this.path, all);
  }

  /** What must never appear in a log. */
  secrets(): string[] {
    return Object.values(readMap<McpLogin>(this.path)).flatMap((l) => [l.tokens?.access_token, l.tokens?.refresh_token].filter((t): t is string => typeof t === "string" && t.length >= 8));
  }
}

/** What approved MCP tools said about themselves. Only fingerprints are kept. */
export class McpPins implements McpToolPins {
  private readonly path: string;

  constructor(configDir: string) {
    this.path = join(configDir, "mcp-tools.json");
  }

  get(id: string): string | undefined {
    const all = readMap<string>(this.path);
    return Object.hasOwn(all, id) ? all[id] : undefined;
  }

  set(id: string, print: string): void {
    writeMap(this.path, { ...readMap<string>(this.path), [id]: print });
  }
}

export interface McpCommandContext {
  mcp: McpManager | undefined;
  /** Servers left out because the folder is not trusted. */
  untrusted: readonly string[];
  open(page: string): Promise<void>;
  print(line: string): void;
}

/** `fry mcp list | login <server> | logout <server>`. */
export async function mcpCommand(args: readonly string[], ctx: McpCommandContext): Promise<number> {
  const [action, name] = args;
  const { mcp } = ctx;
  const servers = mcp?.serverNames() ?? [];
  if (action !== "list" && !name) {
    ctx.print(`Which server? fry mcp ${action} <server>. Servers: ${servers.join(", ") || "none"}`);
    return 1;
  }
  if (!mcp || (name && !servers.includes(name))) {
    ctx.print(name ? `There is no MCP server called "${name}". Servers: ${servers.join(", ") || "none"}` : "No MCP servers. Add them under mcpServers in ~/.config/fry/config.json.");
    for (const u of ctx.untrusted) ctx.print(`Not read, because this folder is not trusted (fry trust): ${u}`);
    return name ? 1 : 0;
  }
  if (action === "logout") {
    ctx.print(mcp.signOut(name!) ? `Signed out of ${name}: Fry's copy of the login is gone.` : `There was no login for ${name}.`);
    return 0;
  }
  if (action === "login") {
    try {
      await mcp.signIn(name!, (page) => {
        // The server picks the page, so the user is told where it leads.
        ctx.print(`Sign in to ${name} at ${page.host}. If no browser opens, open this address yourself:\n\n${page.href}\n`);
        // Not waited for: the opener may run as long as the browser does.
        void ctx.open(page.href).catch(() => {});
      });
      ctx.print(`Signed in to ${name}.`);
      return 0;
    } catch (error) {
      ctx.print(`Not signed in to ${name}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  mcp.start();
  await mcp.ready();
  for (const s of mcp.status()) {
    if (s.state === "connected") await mcp.listTools(s.name);
    const now = mcp.status().find((x) => x.name === s.name) ?? s;
    ctx.print(`${now.name}: ${now.state}${now.tools !== undefined ? `, ${now.tools} tools` : ""}${now.error ? ` (${now.error.split("\n")[0]})` : ""}`);
  }
  await mcp.close();
  return 0;
}
