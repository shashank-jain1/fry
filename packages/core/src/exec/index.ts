import { DockerBackend } from "./docker.js";
import { SshBackend } from "./ssh.js";
import type { ExecBackend, ExecConfig } from "./types.js";

export {
  CWD_MARKER,
  CwdMarkerFilter,
  cwdScript,
  EXEC_SCRUBBED_ENV,
  isSecretEnv,
  type ExecBackend,
  type ExecBackendKind,
  type ExecConfig,
  type ExecLaunch,
  type LaunchOptions,
  scrubbedEnv,
} from "./types.js";
export { DEFAULT_DOCKER_IMAGE, DockerBackend, type DockerBackendOptions } from "./docker.js";
export { DEFAULT_SSH_DIR, SshBackend, type SshBackendOptions } from "./ssh.js";

export interface CreateExecBackendOptions {
  /** The session's workspace (its cwd). */
  workspace: string;
  /** Names the Docker container (`fry-<id>`). */
  sessionId: string;
  /** A short folder for the ssh connection socket. Default `<tmpdir>/fry-<uid>`. */
  runDir?: string;
  /** Notices for the user, such as a Docker image about to be pulled. */
  notify?(text: string): void;
}

/**
 * The backend the user's config asks for, or undefined for "local" (bash runs commands
 * itself). Nothing starts here: the container or the connection comes up on the first command.
 * Throws when the config is incomplete (ssh without a host).
 */
export function createExecBackend(config: ExecConfig | undefined, opts: CreateExecBackendOptions): ExecBackend | undefined {
  const backend = config?.backend ?? "local";
  if (backend === "local") return undefined;
  if (backend === "docker") {
    const docker = config?.docker ?? {};
    return new DockerBackend({
      workspace: opts.workspace,
      sessionId: opts.sessionId,
      ...(docker.image ? { image: docker.image } : {}),
      ...(docker.network ? { network: docker.network } : {}),
      ...(docker.command ? { command: docker.command } : {}),
      ...(opts.notify ? { notify: opts.notify } : {}),
    });
  }
  if (backend === "ssh") {
    const ssh = config?.ssh ?? {};
    if (!ssh.host) throw new Error('The ssh execution backend needs a host: set exec.ssh.host or use --exec ssh:<host>.');
    return new SshBackend({
      workspace: opts.workspace,
      host: ssh.host,
      ...(ssh.dir ? { dir: ssh.dir } : {}),
      ...(ssh.exclude ? { exclude: ssh.exclude } : {}),
      ...(ssh.command ? { command: ssh.command } : {}),
      ...(ssh.rsync ? { rsync: ssh.rsync } : {}),
      ...(opts.runDir ? { runDir: opts.runDir } : {}),
    });
  }
  throw new Error(`Unknown execution backend "${String(backend)}": use local, docker or ssh.`);
}

/**
 * `--exec local|docker|ssh:<host>` laid over the user's config: the flag picks the backend
 * (and the host), the config keeps the rest. Throws on a value it does not know.
 */
export function applyExecFlag(flag: string, config: ExecConfig = {}): ExecConfig {
  if (flag === "local" || flag === "docker") return { ...config, backend: flag };
  if (flag === "ssh") {
    if (!config.ssh?.host) throw new Error("--exec ssh needs a host: --exec ssh:<host>.");
    return { ...config, backend: "ssh" };
  }
  if (flag.startsWith("ssh:") && flag.length > 4) return { ...config, backend: "ssh", ssh: { ...config.ssh, host: flag.slice(4) } };
  throw new Error(`--exec takes local, docker or ssh:<host>, not "${flag}".`);
}
