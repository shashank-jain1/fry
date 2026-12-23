import { isSecretEnv } from "../exec/types.js";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sandboxAvailable, wrapCommand } from "./bwrap.js";
import { linkedGitDir, resolvePolicy, type SandboxConfig, type SandboxPolicy } from "./policy.js";
import { reachScript } from "../page/reach.js";
import { AllowlistProxy, type BlockedHost, formatBlocked } from "./proxy.js";

/** Environment variables that never enter the sandbox: model keys an allowed host could carry away. */
// Inside the sandbox even the agent sockets are dropped: nothing there should sign or authenticate.
const SCRUBBED_ENV = { test: (name: string) => isSecretEnv(name) || name === "SSH_AUTH_SOCK" || name === "GPG_AGENT_INFO" };

export interface SandboxRuntimeOptions {
  workspace: string;
  /** A private folder for the sandbox's /tmp. Created on first use. */
  tmpDir: string;
  /** Where the proxy's Unix socket goes. Must be short: socket paths are limited to 107 bytes. */
  socketDir: string;
  /** Files that must never be readable inside, such as Fry's own key file. */
  secretFiles?: string[];
  home?: string;
}

export interface PreparedCommand {
  file: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * The sandbox for one session: the policy, resolved per command (plan mode makes the
 * workspace read-only), and the allowlist proxy, started on first use and shared by
 * every command after.
 */
export class SandboxRuntime {
  private proxy: AllowlistProxy | undefined;
  private starting: Promise<void> | undefined;
  private readonly opts: SandboxRuntimeOptions;

  private readonly linkedGitDir: string | null;
  constructor(
    private readonly config: SandboxConfig,
    opts: SandboxRuntimeOptions,
  ) {
    // Resolved now, so the path bash writes to is the path the policy mounts.
    mkdirSync(opts.tmpDir, { recursive: true, mode: 0o700 });
    this.opts = { ...opts, tmpDir: realpathSync(opts.tmpDir) };
    this.linkedGitDir = linkedGitDir(opts.workspace, opts.home ?? homedir()) ?? null;
  }

  get tmpDir(): string {
    return this.opts.tmpDir;
  }

  get enabled(): boolean {
    return this.config.enabled !== false;
  }

  policy(readOnlyWorkspace: boolean): SandboxPolicy {
    return resolvePolicy(this.config, {
      workspace: this.opts.workspace,
      home: this.opts.home ?? homedir(),
      tmpDir: this.opts.tmpDir,
      readOnlyWorkspace,
      linkedGitDir: this.linkedGitDir,
      ...(this.opts.secretFiles ? { secretFiles: this.opts.secretFiles } : {}),
    });
  }

  /**
   * Wrap a script for spawning. Throws with a reason the model can relay when the sandbox
   * cannot start: commands never fall back to running unsandboxed.
   */
  async prepare(script: string, cwd: string, readOnlyWorkspace: boolean, env: NodeJS.ProcessEnv, reach?: string): Promise<PreparedCommand> {
    const policy = this.policy(readOnlyWorkspace);
    const available = await sandboxAvailable({ network: policy.network });
    if (!available.ok) throw new Error(`The sandbox cannot start, so the command was not run. ${available.reason}`);
    mkdirSync(policy.tmpDir, { recursive: true, mode: 0o700 });
    if (policy.network === "allowlist") await this.startProxy(policy.allowDomains);
    const clean: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(env)) if (!SCRUBBED_ENV.test(k)) clean[k] = v;
    // Home is read-only inside, so package managers would fail to write their caches there.
    // Point them at the private temp folder instead (kept for the session, not shared).
    const cache = join(policy.tmpDir, "cache");
    Object.assign(clean, {
      XDG_CACHE_HOME: cache,
      npm_config_cache: join(cache, "npm"),
      YARN_CACHE_FOLDER: join(cache, "yarn"),
      npm_config_store_dir: join(cache, "pnpm-store"),
      GOMODCACHE: join(cache, "go-mod"),
    });
    const wrapped = wrapCommand(policy, `${reach ? reachScript(reach) : ""}${script}`, {
      cwd,
      env: clean,
      ...(this.proxy?.socketPath ? { proxySocket: this.proxy.socketPath } : {}),
    });
    // Leftovers from an earlier command would be blamed on this one.
    this.proxy?.takeBlocked();
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(clean)) if (v !== undefined) merged[k] = v;
    return { file: wrapped.file, args: wrapped.args, env: { ...merged, ...wrapped.env } };
  }

  /** Hosts the proxy refused since the last call, as a note for the tool result ("" when none). */
  blockedNote(): string {
    return formatBlocked(this.takeBlocked());
  }

  takeBlocked(): BlockedHost[] {
    return this.proxy?.takeBlocked() ?? [];
  }

  async stop(): Promise<void> {
    const proxy = this.proxy;
    this.proxy = undefined;
    this.starting = undefined;
    await proxy?.stop();
  }

  private startProxy(allowDomains: string[]): Promise<void> {
    if (this.proxy?.socketPath) return Promise.resolve();
    this.starting ??= (async () => {
      mkdirSync(this.opts.socketDir, { recursive: true, mode: 0o700 });
      const proxy = new AllowlistProxy({ allowDomains });
      await proxy.start(join(this.opts.socketDir, `fry-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`));
      this.proxy = proxy;
    })().catch((error: unknown) => {
      this.starting = undefined;
      throw new Error(`The sandbox's network proxy could not start, so the command was not run. ${error instanceof Error ? error.message : String(error)}`);
    });
    return this.starting;
  }
}
