import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type NetworkMode = "off" | "allowlist" | "on";

/** The `sandbox` block of the user's settings. */
export interface SandboxConfig {
  enabled?: boolean;
  network?: NetworkMode;
  /** Added to the default list. `host`, `host:port`, or `*.host` / `.host` for subdomains. */
  allowDomains?: string[];
  /** Extra writable paths. `~` is the home folder; relative paths are taken from the workspace. */
  write?: string[];
  /** Extra unreadable paths, on top of the credential folders. */
  denyRead?: string[];
}

export interface ResolveOptions {
  workspace: string;
  home: string;
  /** A private folder, created by the caller, that the sandbox sees as /tmp. */
  tmpDir: string;
  /** Plan mode: the workspace is mounted read-only too. */
  readOnlyWorkspace?: boolean;
  /** Fry's own secrets (the key file). Never readable inside the sandbox. */
  secretFiles?: string[];
  /** The linked worktree's git folder, found when the session started; null for none. Found now when absent. */
  linkedGitDir?: string | null;
}

/** What the sandbox enforces, with every path absolute and symlinks resolved. */
export interface SandboxPolicy {
  enabled: boolean;
  network: NetworkMode;
  /** Defaults followed by the user's entries. */
  allowDomains: string[];
  workspace: string;
  home: string;
  tmpDir: string;
  readOnlyWorkspace: boolean;
  /** Writable besides the workspace and the private temp folder. Missing paths are skipped at spawn. */
  write: string[];
  /** Unreadable. Missing paths are skipped at spawn, so one created later is covered from then on. */
  denyRead: string[];
  /** Read-only even though they sit inside a writable folder. Missing paths are skipped at spawn. */
  readOnly: string[];
}

/** Credential stores under the home folder, relative to it. */
export const DEFAULT_DENY_READ: readonly string[] = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/gcloud",
  ".azure",
  ".kube",
  ".docker/config.json",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".config/gh",
  ".claude",
  ".codex",
  ".gemini",
  ".local/share/opencode/auth.json",
  ".config/git/credentials",
  ".vault-token",
  ".pgpass",
  ".my.cnf",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".terraform.d",
  ".config/rclone",
  ".password-store",
  ".local/share/keyrings",
  ".bash_history",
  ".zsh_history",
  ".local/share/fish/fish_history",
  ".python_history",
  ".node_repl_history",
  ".mozilla",
  ".config/google-chrome",
  ".config/chromium",
  ".config/BraveSoftware",
  ".config/fry/auth.json",
  ".config/fry/config.json",
  ".config/fry/trusted.json",
];

/** Package registries and code hosts. An entry without a port allows ports 80 and 443. */
export const DEFAULT_ALLOW_DOMAINS: readonly string[] = [
  "registry.npmjs.org",
  "www.npmjs.com",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "gitlab.com",
  "bitbucket.org",
  "proxy.golang.org",
  "sum.golang.org",
  "rubygems.org",
  "repo.maven.apache.org",
  "deb.debian.org",
  "archive.ubuntu.com",
  "security.ubuntu.com",
];

/** Inside the workspace, relative to it: places where a write would run code or change Fry's settings later. */
export const PROTECTED_IN_WORKSPACE: readonly string[] = [".git/hooks", ".git/config", ".fry"];

/** Ports an allowlist entry without a port stands for. */
export const DEFAULT_PORTS: readonly number[] = [80, 443];

export function resolvePolicy(config: SandboxConfig | undefined, options: ResolveOptions): SandboxPolicy {
  const workspace = realish(resolve(options.workspace));
  const home = realish(resolve(options.home));
  const tmpDir = realish(resolve(options.tmpDir));
  const readOnlyWorkspace = options.readOnlyWorkspace ?? false;
  const expand = (input: string): string => {
    const trimmed = input.trim();
    if (trimmed === "~") return home;
    if (trimmed.startsWith("~/")) return realish(resolve(home, trimmed.slice(2)));
    return realish(isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspace, trimmed));
  };

  const userWrite = (config?.write ?? []).filter((p) => p.trim() !== "").map(expand);
  // Worked out once, when the session starts (see SandboxRuntime): a command must not be able to
  // widen the next command's sandbox by writing a `.git` file that points somewhere else.
  const linked = options.linkedGitDir !== undefined ? options.linkedGitDir ?? undefined : linkedGitDir(workspace, home);
  const git = readOnlyWorkspace ? undefined : linked;
  const write = unique([...userWrite, ...(git ? [git] : [])])
    // In plan mode nothing inside the workspace is writable, whatever the settings say.
    .filter((p) => !(readOnlyWorkspace && isInside(workspace, p)));

  // A default gives way where the user chose that very folder to work in or to write to.
  const chosen = new Set([workspace, ...userWrite]);
  const denyRead = unique([
    ...DEFAULT_DENY_READ.map((p) => realish(join(home, p))).filter((p) => !chosen.has(p)),
    ...(options.secretFiles ?? []).map(expand),
    ...(config?.denyRead ?? []).filter((p) => p.trim() !== "").map(expand),
  ]);

  const readOnly = unique([
    ...PROTECTED_IN_WORKSPACE.map((p) => realish(join(workspace, p))),
    ...(git ? [realish(join(git, "hooks")), realish(join(git, "config"))] : []),
  ]);

  return {
    enabled: config?.enabled ?? true,
    network: config?.network ?? "allowlist",
    allowDomains: unique([...DEFAULT_ALLOW_DOMAINS, ...(config?.allowDomains ?? []).map((d) => d.trim()).filter(Boolean)]),
    workspace,
    home,
    tmpDir,
    readOnlyWorkspace,
    write,
    denyRead,
    readOnly,
  };
}

/**
 * True when `host` (and `port`, if given) is covered by the list.
 * `example.com` matches that name only; `*.example.com` and `.example.com` match its subdomains at any
 * depth but not `example.com` itself. An entry may end in `:port`: then it covers that port only.
 * Without one it covers ports 80 and 443. When `port` is omitted only the name is compared.
 */
export function domainAllowed(host: string, list: readonly string[], port?: number): boolean {
  const name = normalizeHost(host);
  if (name === "") return false;
  for (const raw of list) {
    const entry = parseEntry(raw);
    if (!entry) continue;
    if (port !== undefined && !(entry.port === undefined ? DEFAULT_PORTS.includes(port) : entry.port === port)) continue;
    if (entry.wildcard ? name.endsWith(`.${entry.host}`) && name.length > entry.host.length + 1 : name === entry.host) {
      return true;
    }
  }
  return false;
}

/** Lower case, no brackets around an IPv6 address, no trailing dot. */
export function normalizeHost(host: string): string {
  let name = host.trim().toLowerCase();
  if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
  return name.replace(/\.$/, "");
}

interface Entry {
  host: string;
  wildcard: boolean;
  port: number | undefined;
}

function parseEntry(raw: string): Entry | undefined {
  let text = raw.trim().toLowerCase();
  let port: number | undefined;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  if (bracketed) {
    text = bracketed[1]!;
    if (bracketed[2] !== undefined) port = Number(bracketed[2]);
  } else if (text.indexOf(":") === text.lastIndexOf(":")) {
    // One colon is host:port; more than one is a bare IPv6 address.
    const withPort = /^(.*):(\d+)$/.exec(text);
    if (withPort) {
      text = withPort[1]!;
      port = Number(withPort[2]);
    }
  }
  if (port !== undefined && (port < 1 || port > 65535)) return undefined;
  let wildcard = false;
  if (text.startsWith("*.")) {
    wildcard = true;
    text = text.slice(2);
  } else if (text.startsWith(".")) {
    wildcard = true;
    text = text.slice(1);
  }
  text = text.replace(/\.$/, "");
  // A bare "*" would allow everything; that is what network "on" is for.
  if (text === "" || text.includes("*") || /[\s/]/.test(text)) return undefined;
  return { host: text, wildcard, port };
}

/**
 * In a linked worktree or a submodule, `.git` is a file that points at the real git folder outside the
 * workspace. Git commands need to write there, so it is treated like the `.git` of a plain checkout.
 */
export function linkedGitDir(workspace: string, home?: string): string | undefined {
  try {
    const dotGit = join(workspace, ".git");
    if (!statSync(dotGit).isFile()) return undefined;
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    if (!match) return undefined;
    const gitDir = resolve(workspace, match[1]!);
    let common = gitDir;
    try {
      common = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
    } catch {
      // a submodule has no commondir
    }
    if (!statSync(common).isDirectory()) return undefined;
    const real = realish(common);
    // It must really be a git folder, and never the home folder, `/` or a folder above home.
    if (!existsSync(join(real, "HEAD")) || !existsSync(join(real, "objects"))) return undefined;
    if (real === "/" || (home && isInside(real, realish(home)))) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** The real path; for a path that does not exist yet, the real path of its nearest existing parent plus the rest. */
export function realish(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return join(realish(parent), relative(parent, path));
  }
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}
