/**
 * MCP server configuration in the same shape as Claude Code's `.mcp.json`:
 * `{ "mcpServers": { "<name>": { "command": "...", ... } } }`, or the bare map.
 */

interface McpCommon {
  /** Per-call timeout for this server's tools, in ms. Overrides the manager's default. */
  timeoutMs?: number;
  /** Listed but not started. */
  disabled?: boolean;
}

export interface McpStdioConfig extends McpCommon {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Working directory of the server process; relative paths resolve against the session's. */
  cwd?: string;
}

export interface McpRemoteConfig extends McpCommon {
  /** `http` is streamable HTTP; `sse` is the legacy HTTP+SSE transport. */
  type: "http" | "sse";
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioConfig | McpRemoteConfig;

const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Read the servers out of a parsed config file. Bad entries are skipped with a warning
 * rather than failing the whole file. `${VAR}` references are left as they are: the
 * manager fills them in when it connects (see `expandEnv`).
 */
export function parseMcpServers(value: unknown, file: string): { servers: Record<string, McpServerConfig>; warnings: string[] } {
  const servers: Record<string, McpServerConfig> = {};
  const warnings: string[] = [];
  if (!isObject(value)) {
    warnings.push(`${file}: expected an object with "mcpServers".`);
    return { servers, warnings };
  }
  let map: unknown = value;
  if ("mcpServers" in value) {
    map = value.mcpServers;
    if (!isObject(map)) {
      warnings.push(`${file}: "mcpServers" must be an object.`);
      return { servers, warnings };
    }
  }
  for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
    const where = `${file}: MCP server "${name}"`;
    if (!NAME.test(name)) {
      warnings.push(`${where}: names may use only letters, digits, "_" and "-" (at most 64 characters); skipped.`);
      continue;
    }
    if (!isObject(raw)) {
      warnings.push(`${where}: expected an object; skipped.`);
      continue;
    }
    const problem = checkServer(raw);
    if (typeof problem === "string") {
      warnings.push(`${where}: ${problem}; skipped.`);
      continue;
    }
    servers[name] = problem;
  }
  return { servers, warnings };
}

function checkServer(raw: Record<string, unknown>): McpServerConfig | string {
  const common: McpCommon = {};
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !(raw.timeoutMs > 0)) return '"timeoutMs" must be a positive number';
    common.timeoutMs = raw.timeoutMs;
  }
  if (raw.disabled !== undefined) {
    if (typeof raw.disabled !== "boolean") return '"disabled" must be true or false';
    common.disabled = raw.disabled;
  }
  const type = raw.type ?? (raw.url !== undefined && raw.command === undefined ? "http" : "stdio");
  if (type === "stdio") {
    if (typeof raw.command !== "string" || raw.command.trim() === "") return '"command" must be a non-empty string';
    const out: McpStdioConfig = { ...(raw.type === "stdio" ? { type: "stdio" as const } : {}), command: raw.command, ...common };
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || !raw.args.every((a) => typeof a === "string")) return '"args" must be a list of strings';
      out.args = raw.args;
    }
    if (raw.env !== undefined) {
      if (!isStringMap(raw.env)) return '"env" must map names to strings';
      out.env = raw.env;
    }
    if (raw.cwd !== undefined) {
      if (typeof raw.cwd !== "string") return '"cwd" must be a string';
      out.cwd = raw.cwd;
    }
    return out;
  }
  if (type === "http" || type === "sse") {
    if (typeof raw.url !== "string" || raw.url.trim() === "") return '"url" must be a non-empty string';
    const out: McpRemoteConfig = { type, url: raw.url, ...common };
    if (raw.headers !== undefined) {
      if (!isStringMap(raw.headers)) return '"headers" must map names to strings';
      out.headers = raw.headers;
    }
    return out;
  }
  return `unknown type ${JSON.stringify(type)} (use stdio, http or sse)`;
}

/**
 * Fill `${VAR}` and `${VAR:-default}` in every string of a server config (command, args,
 * env values, cwd, url, header values). A variable that is unset and has no default becomes
 * "" and adds a warning that names the variable, never a value.
 */
export function expandEnv<T extends McpServerConfig>(value: T, env: NodeJS.ProcessEnv): { value: T; warnings: string[] } {
  const missing = new Set<string>();
  const out = expandValue(value, env, missing) as T;
  const warnings = [...missing].map((name) => `environment variable ${name} is not set; using an empty string`);
  return { value: out, warnings };
}

/** Expand one string. Exported for tests and for other config readers. */
export function expandString(text: string, env: NodeJS.ProcessEnv, missing?: Set<string>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_all, name: string, fallback: string | undefined) => {
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (fallback !== undefined) return fallback;
    if (v === undefined) missing?.add(name);
    return "";
  });
}

function expandValue(value: unknown, env: NodeJS.ProcessEnv, missing: Set<string>): unknown {
  if (typeof value === "string") return expandString(value, env, missing);
  if (Array.isArray(value)) return value.map((v) => expandValue(v, env, missing));
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandValue(v, env, missing);
    return out;
  }
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((v) => typeof v === "string");
}
