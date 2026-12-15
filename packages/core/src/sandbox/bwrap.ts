import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, sep } from "node:path";
import { isInside, type NetworkMode, type SandboxPolicy } from "./policy.js";

export interface BwrapOptions {
  /** Where the command starts. It must be visible inside the sandbox. */
  cwd: string;
  /** Allowlist mode: the port the bridge to the proxy listens on, inside the sandbox. Default 3128. */
  proxyPort?: number;
  /** Allowlist mode: the Unix socket of the running AllowlistProxy, on the host. */
  proxySocket?: string;
  /** More writable paths for this one command. Each must exist; it appears at the same path inside. */
  extraWrite?: string[];
}

export interface WrapOptions extends BwrapOptions {
  /** Default: `bwrap` from PATH. */
  bwrapPath?: string;
  /** Default: `socat` from PATH, looked up inside the sandbox. */
  socatPath?: string;
  /** The environment the command will get, so a GIT_CONFIG_COUNT already in it is extended. Default: process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface WrappedCommand {
  file: string;
  args: string[];
  /** To merge over the environment the command would have had. */
  env: Record<string, string>;
}

export type SandboxAvailability = { ok: true; socat: boolean } | { ok: false; reason: string };

export const DEFAULT_PROXY_PORT = 3128;
/** Where the proxy's socket appears inside the sandbox. */
export const SANDBOX_PROXY_SOCKET = "/run/fry/proxy.sock";

/**
 * The bubblewrap options for one command, up to but not including `--` and the command itself.
 * Looks at the file system only to skip paths that do not exist.
 *
 * Layout: the whole file system read-only; fresh /dev and /proc; an empty /run, because that is where
 * the sockets live that would let a command act outside the sandbox (the D-Bus session bus, Docker,
 * agents); the private temp folder as /tmp; then the workspace and the other writable, unreadable and
 * read-only paths, parents before children so the most specific rule wins.
 */
export function buildBwrapArgs(policy: SandboxPolicy, opts: BwrapOptions): string[] {
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run"];
  const uid = process.getuid?.();
  if (uid !== undefined) args.push("--perms", "0700", "--dir", `/run/user/${uid}`);
  if (policy.network === "on") {
    // /etc/resolv.conf usually points into /run. Only the file comes back, not the resolver's sockets.
    const resolv = real("/etc/resolv.conf");
    if (resolv && isInside("/run", resolv)) args.push("--ro-bind", resolv, resolv);
  }
  args.push("--bind", policy.tmpDir, "/tmp");

  const mounts: Mount[] = [];
  const writable = [policy.tmpDir, ...policy.write, ...(opts.extraWrite ?? [])];
  mounts.push({ path: policy.workspace, rank: 0, kind: policy.readOnlyWorkspace ? "ro" : "rw" });
  for (const path of writable) {
    const found = real(path);
    if (found && found !== policy.workspace) mounts.push({ path: found, rank: 0, kind: "rw" });
  }
  // A path under the host's /tmp or /run is already out of sight unless something above brought it back.
  const visible = (path: string) =>
    !HIDDEN.some((root) => isInside(root, path)) || mounts.some((m) => m.rank === 0 && isInside(m.path, path));
  for (const path of policy.denyRead) {
    const found = real(path);
    if (!found || !visible(found)) continue;
    mounts.push({ path: found, rank: 1, kind: isDirectory(found) ? "deny-dir" : "deny-file" });
  }
  for (const path of policy.readOnly) {
    const found = real(path);
    if (found && visible(found)) mounts.push({ path: found, rank: 2, kind: "ro" });
  }

  // Parents before children, so the most specific rule wins. Below an unreadable path only a writable
  // one can bring something back: another unreadable or read-only rule there has nothing left to do.
  const kept: Mount[] = [];
  for (const mount of mounts.sort(byDepth)) {
    if (kept.some((m) => m.kind === mount.kind && m.path === mount.path)) continue;
    const over = kept.findLast((m) => isInside(m.path, mount.path));
    if (mount.rank > 0 && over && (over.kind === "deny-dir" || over.kind === "deny-file")) continue;
    kept.push(mount);
  }
  // A read-only mount protects a folder, not its name: `mv .git old && mkdir -p .git/hooks` would make
  // a new, writable one. A mount point cannot be renamed, so each folder between a protected path and
  // the writable mount around it is bound onto itself.
  for (const mount of kept.filter((m) => m.rank === 2)) {
    const around = kept.findLast((m) => m.path !== mount.path && isInside(m.path, mount.path));
    if (around?.kind !== "rw") continue;
    for (let dir = dirname(mount.path); dir !== around.path && isInside(around.path, dir); dir = dirname(dir)) {
      if (!kept.some((m) => m.path === dir)) kept.push({ path: dir, rank: 0, kind: "rw" });
    }
  }
  kept.sort(byDepth);
  const sealed: string[] = [];
  for (const mount of kept) {
    if (mount.kind === "rw") args.push("--bind", mount.path, mount.path);
    else if (mount.kind === "ro") args.push("--ro-bind", mount.path, mount.path);
    else if (mount.kind === "deny-file") {
      // A device node bound outside /dev cannot be opened, so reading the file fails with "Permission denied".
      args.push("--ro-bind", "/dev/null", mount.path);
    } else {
      // An empty folder nobody can enter; passable only when something below it has to stay reachable.
      const passable = kept.some((m) => m !== mount && m.path !== mount.path && isInside(mount.path, m.path));
      args.push("--perms", passable ? "0555" : "0000", "--tmpfs", mount.path);
      sealed.push(mount.path);
    }
  }
  if (policy.network === "allowlist" && opts.proxySocket) {
    args.push("--dir", "/run/fry", "--ro-bind", opts.proxySocket, SANDBOX_PROXY_SOCKET);
  }
  // Last, once every mount point inside them exists.
  for (const path of sealed) args.push("--remount-ro", path);

  args.push("--unshare-pid", "--unshare-ipc", "--unshare-uts");
  if (policy.network !== "on") args.push("--unshare-net");
  // --new-session keeps the command off the caller's terminal. Stopping it still works: a signal to the
  // process group ends bwrap, --die-with-parent then kills the sandbox's init, and the kernel kills
  // everything else in the PID namespace with it.
  args.push("--die-with-parent", "--new-session", "--chdir", opts.cwd);
  return args;
}

/**
 * What to spawn instead of `bash -c script`. Spawn it the same way (own process group, same stdio) and
 * merge `env` over the command's environment. The exit status is the script's own.
 *
 * In allowlist mode the script runs behind a small bridge: socat listens on 127.0.0.1 inside the
 * sandbox and passes each connection to the proxy's Unix socket, and the proxy variables point at it.
 * The bridge goes away with the sandbox when the script ends.
 */
export function wrapCommand(policy: SandboxPolicy, script: string, opts: WrapOptions): WrappedCommand {
  const env: Record<string, string> = { TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp" };
  const uid = process.getuid?.();
  if (uid !== undefined) env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  const args = buildBwrapArgs(policy, opts);
  const file = opts.bwrapPath ?? "bwrap";
  if (policy.network !== "allowlist") return { file, args: [...args, "--", "bash", "-c", script], env };

  if (!opts.proxySocket) throw new Error("Sandbox network is \"allowlist\" but no proxy socket was given.");
  const port = opts.proxyPort ?? DEFAULT_PROXY_PORT;
  Object.assign(env, proxyEnv(port, opts.env ?? process.env));
  const bridge = [
    `${shellQuote(opts.socatPath ?? "socat")} TCP-LISTEN:${port},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${SANDBOX_PROXY_SOCKET} </dev/null >/dev/null 2>&1 &`,
    "__fry_try=0",
    `until (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null; do`,
    "  __fry_try=$((__fry_try + 1))",
    '  if [ "$__fry_try" -ge 100 ]; then',
    '    echo "fry sandbox: the network bridge did not start, so this command has no network" >&2',
    "    break",
    "  fi",
    "  sleep 0.02",
    "done",
    "unset __fry_try",
    // exec: the script's status is the sandbox's status. The bridge dies with the PID namespace.
    'exec bash -c "$1"',
  ].join("\n");
  return { file, args: [...args, "--", "bash", "-c", bridge, "fry-sandbox", script], env };
}

function proxyEnv(port: number, base: NodeJS.ProcessEnv): Record<string, string> {
  const url = `http://127.0.0.1:${port}`;
  const noProxy = "localhost,127.0.0.1,::1";
  // Git reads extra settings from numbered variables; keep any that are already there.
  const count = Number.parseInt(base.GIT_CONFIG_COUNT ?? "0", 10);
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    npm_config_proxy: url,
    npm_config_https_proxy: url,
    YARN_HTTP_PROXY: url,
    YARN_HTTPS_PROXY: url,
    PIP_PROXY: url,
    CARGO_HTTP_PROXY: url,
    // Node's own fetch and http clients follow the variables above only when told to.
    NODE_USE_ENV_PROXY: "1",
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "http.proxy",
    [`GIT_CONFIG_VALUE_${n}`]: url,
  };
}

const probes = new Map<string, Promise<SandboxAvailability>>();

/**
 * Whether commands can be sandboxed on this machine, found by running bubblewrap once for real.
 * A yes is kept for the life of the process. Callers must refuse to run a command when it is
 * not `ok`: there is no unsandboxed fallback.
 *
 * `socat` is needed for network "allowlist" only. Pass the network mode to have a missing socat
 * reported as a failure; otherwise read the `socat` field.
 */
export function sandboxAvailable(
  opts: { network?: NetworkMode; bwrapPath?: string; socatPath?: string } = {},
): Promise<SandboxAvailability> {
  const bwrap = opts.bwrapPath ?? "bwrap";
  const socat = opts.socatPath ?? "socat";
  const shareNet = opts.network === "on";
  const key = JSON.stringify([bwrap, socat, shareNet]);
  let probe = probes.get(key);
  if (!probe) {
    probe = runProbe(bwrap, socat, shareNet);
    probes.set(key, probe);
    // A failure is asked again next time: the user may have installed bubblewrap in the meantime.
    void probe.then((result) => {
      if (!result.ok) probes.delete(key);
    });
  }
  return probe.then((result) => {
    if (result.ok && !result.socat && opts.network === "allowlist") {
      return {
        ok: false,
        reason: `socat was not found (${socat}). The sandbox needs it to reach the allowlist proxy. Install it (Debian/Ubuntu: sudo apt install socat), or set sandbox.network to "off" or "on".`,
      };
    }
    return result;
  });
}

async function runProbe(bwrap: string, socat: string, shareNet: boolean): Promise<SandboxAvailability> {
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run", "--tmpfs", "/tmp"];
  args.push("--unshare-pid", "--unshare-ipc", "--unshare-uts", ...(shareNet ? [] : ["--unshare-net"]));
  args.push("--die-with-parent", "--new-session", "--", "true");
  const ran = await run(bwrap, args);
  if (ran.missing) {
    return {
      ok: false,
      reason: `bubblewrap was not found (${bwrap}). The sandbox needs it. Install it (Debian/Ubuntu: sudo apt install bubblewrap).`,
    };
  }
  if (ran.code !== 0) {
    const said = ran.output.trim().split("\n").slice(-3).join(" ").slice(0, 400);
    const userns = /namespace|uid map|setting up|Operation not permitted|Permission denied/i.test(said);
    const hint = userns
      ? " Unprivileged user namespaces look blocked. On Ubuntu 24.04 and later AppArmor restricts them: allow bwrap with an AppArmor profile, or run `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`. On other systems check `kernel.unprivileged_userns_clone` and `user.max_user_namespaces`."
      : "";
    return { ok: false, reason: `bubblewrap could not start a sandbox: ${said || `exit ${ran.code ?? "by signal"}`}.${hint}` };
  }
  return { ok: true, socat: !(await run(socat, ["-V"])).missing };
}

function run(file: string, args: string[]): Promise<{ missing: boolean; code: number | null; output: string }> {
  return new Promise((done) => {
    execFile(file, args, { timeout: 10_000, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      const missing = error?.code === "ENOENT" || error?.code === "EACCES";
      done({ missing, code, output: `${stdout}${stderr}${error && code === null && !missing ? error.message : ""}` });
    });
  });
}

interface Mount {
  path: string;
  /** Among mounts at the same depth: writable first, then unreadable, then read-only. */
  rank: 0 | 1 | 2;
  kind: "rw" | "ro" | "deny-dir" | "deny-file";
}

/** Replaced wholesale inside the sandbox, so host paths under them are not there. */
const HIDDEN = ["/tmp", "/run"];

function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function byDepth(a: Mount, b: Mount): number {
  return depth(a.path) - depth(b.path) || a.rank - b.rank;
}

function depth(path: string): number {
  return path.split(sep).filter(Boolean).length;
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}
