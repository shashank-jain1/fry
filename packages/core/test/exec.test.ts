import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyExecFlag, createExecBackend, CwdMarkerFilter, DockerBackend, SshBackend, scrubbedEnv } from "../src/exec/index.js";
import { bashTool } from "../src/tools/bash.js";
import { createToolState } from "../src/tools/registry.js";
import type { ToolContext, ToolSessionState } from "../src/tools/types.js";

let calls = 0;
function context(state: ToolSessionState, signal = new AbortController().signal): ToolContext {
  return { state, callId: `exec-${++calls}`, signal, progress: () => {} };
}

function waitFor(check: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      if (check()) resolve(true);
      else if (Date.now() > end) resolve(false);
      else setTimeout(tick, 100);
    };
    tick();
  });
}

describe("exec helpers", () => {
  it("pulls the cwd marker out of stderr, across chunks", () => {
    const filter = new CwdMarkerFilter();
    expect(filter.push("Error: no such container\n\u001eFRY_")).toBe("Error: no such container\n");
    expect(filter.push("CWD:/work/sub\n")).toBe("");
    expect(filter.flush()).toBe("");
    expect(filter.cwd).toBe("/work/sub");
  });

  it("keeps model keys out of the clients' environment", () => {
    const env = scrubbedEnv({ ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", PATH: "/bin", DOCKER_HOST: "unix:///x" });
    expect(env).toEqual({ PATH: "/bin", DOCKER_HOST: "unix:///x" });
  });

  it("builds backends from config and the --exec flag", () => {
    expect(createExecBackend(undefined, { workspace: "/w", sessionId: "s" })).toBeUndefined();
    expect(createExecBackend({ backend: "local" }, { workspace: "/w", sessionId: "s" })).toBeUndefined();
    const docker = createExecBackend({ backend: "docker" }, { workspace: "/w", sessionId: "ses_1" });
    expect(docker).toBeInstanceOf(DockerBackend);
    expect(docker?.sandboxed()).toBe(true);
    expect(docker?.describe()).toBe("Docker container fry-ses_1 (image node:24-bookworm, network none)");
    expect(createExecBackend({ backend: "docker", docker: { network: "bridge" } }, { workspace: "/w", sessionId: "s" })?.sandboxed()).toBe(false);
    const ssh = createExecBackend(applyExecFlag("ssh:devbox", { ssh: { dir: "~/fry-work" } }), { workspace: "/w/proj", sessionId: "s" });
    expect(ssh).toBeInstanceOf(SshBackend);
    expect(ssh?.sandboxed()).toBe(false);
    expect((ssh as SshBackend).remoteDir).toMatch(/^fry-work\/proj-[0-9a-f]{10}$/);
    expect(() => createExecBackend({ backend: "ssh" }, { workspace: "/w", sessionId: "s" })).toThrow(/needs a host/);
    expect(() => applyExecFlag("ftp")).toThrow(/--exec takes/);
    expect(() => new SshBackend({ workspace: "/w", host: "-oProxyCommand=x" })).toThrow(/Not an ssh host/);
  });
});

// ── Docker ─────────────────────────────────────────────────────────
// Uses an image already present locally; never pulls. The workspace lives under the repo's
// node_modules/.cache, inside $HOME, because Docker Desktop only shares $HOME with containers.

const IMAGE = "n8nio/n8n:latest";
const repo = fileURLToPath(new URL("../../..", import.meta.url));

function dockerUsable(): { ok: boolean; dir?: string } {
  if (spawnSync("docker", ["info", "--format", "{{.ID}}"], { stdio: "ignore", timeout: 20_000 }).status !== 0) return { ok: false };
  if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", timeout: 20_000 }).status !== 0) return { ok: false };
  const base = join(repo, "node_modules", ".cache");
  mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, "fry-exec-")));
  // Can this folder be mounted at all?
  const probe = spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${dir}:${dir}`, "--entrypoint", "true", IMAGE], { stdio: "ignore", timeout: 60_000 });
  if (probe.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    return { ok: false };
  }
  return { ok: true, dir };
}

const docker = dockerUsable();

function inContainer(name: string, script: string): string {
  return spawnSync("docker", ["exec", name, "sh", "-c", script], { encoding: "utf8", timeout: 20_000 }).stdout ?? "";
}

function containerExists(name: string): boolean {
  return spawnSync("docker", ["inspect", name], { stdio: "ignore", timeout: 20_000 }).status === 0;
}

describe.skipIf(!docker.ok)("docker backend", () => {
  const ws = docker.dir ?? "";
  const sessionId = `test-${process.pid}-${Date.now().toString(36)}`;
  let backend: DockerBackend;
  let state: ToolSessionState;

  beforeAll(() => {
    backend = new DockerBackend({ workspace: ws, sessionId, image: IMAGE });
    state = createToolState(ws, join(mkdtempSync(join(tmpdir(), "fry-exec-spill-")), "spill"));
    state.exec = backend;
  });

  afterAll(async () => {
    for (const job of state.jobs.values()) job.kill();
    await backend.close();
    spawnSync("docker", ["rm", "-f", backend.container], { stdio: "ignore" });
    rmSync(ws, { recursive: true, force: true });
  });

  it("runs a command in the container, with its output and exit code", async () => {
    const out = await bashTool.execute({ command: "echo hello; echo oops >&2; echo $FRY $NO_COLOR; id -u; exit 3" }, context(state));
    expect(out.isError).toBe(true);
    expect(out.content).toContain("hello\noops\n1 1");
    expect(out.content).toContain(String(process.getuid?.() ?? 1000));
    expect(out.content).toContain("[exit code 3]");
    // The image has no bash, so the first command says it fell back to sh.
    expect(out.content).toContain("has no bash; commands run with sh");
    expect(out.details?.exitCode).toBe(3);
    expect(containerExists(backend.container)).toBe(true);
    // The workspace is mounted at the same path.
    const made = await bashTool.execute({ command: "echo inside > made.txt && pwd" }, context(state));
    expect(made.content).toBe(ws);
    expect(readFileSync(join(ws, "made.txt"), "utf8")).toBe("inside\n");
  }, 120_000);

  it("keeps the working directory between calls", async () => {
    mkdirSync(join(ws, "sub"), { recursive: true });
    const moved = await bashTool.execute({ command: "cd sub" }, context(state));
    expect(moved.content).toContain(`Working directory is now ${join(ws, "sub")}`);
    expect(state.shellCwd).toBe(join(ws, "sub"));
    const here = await bashTool.execute({ command: "pwd" }, context(state));
    expect(here.content).toBe(join(ws, "sub"));
    // A directory outside the workspace has no local counterpart: the cwd stays.
    const out = await bashTool.execute({ command: "cd /usr" }, context(state));
    expect(out.content).toBe("(no output)");
    expect(state.shellCwd).toBe(join(ws, "sub"));
    state.shellCwd = ws;
  });

  it("starts a background job inside the container and kills it there", async () => {
    const out = await bashTool.execute({ command: "echo started; sleep 313", background: true }, context(state));
    expect(out.content).toContain("Started background job");
    const job = [...state.jobs.values()].at(-1);
    expect(job).toBeDefined();
    expect(await waitFor(() => inContainer(backend.container, "ps").includes("sleep 313"))).toBe(true);
    job?.kill();
    expect(await waitFor(() => !inContainer(backend.container, "ps").includes("sleep 313"))).toBe(true);
    expect(await waitFor(() => job?.exitCode !== undefined)).toBe(true);
    expect(readFileSync(job?.logPath ?? "", "utf8")).toContain("started");
  }, 30_000);

  it("stops a timed-out command inside the container, not just the client", async () => {
    const out = await bashTool.execute({ command: "sleep 317", timeout: 1 }, context(state));
    expect(out.content).toContain("[timed out after 1s]");
    expect(await waitFor(() => !inContainer(backend.container, "ps").includes("sleep 317"))).toBe(true);
  }, 20_000);

  it("has no network with network none", async () => {
    expect(backend.sandboxed()).toBe(true);
    // No eth0 and no routes at all (only the header line of /proc/net/route); a real request fails.
    const out = await bashTool.execute(
      { command: "test -e /sys/class/net/eth0 && echo has-eth0; echo routes=$(wc -l < /proc/net/route); wget -q -T 3 -O- http://1.1.1.1/ >/dev/null 2>&1; echo rc=$?" },
      context(state),
    );
    expect(out.content).not.toContain("has-eth0");
    expect(out.content).toContain("routes=1");
    expect(out.content).toMatch(/rc=[1-9]/);
  });

  it("removes stale containers Fry labelled, and only those", async () => {
    const dead = spawnSync("true").pid ?? 999_999;
    const stale = `fry-stale-${process.pid}-${Date.now().toString(36)}`;
    const labels = ["--label", "fry.session=stale", "--label", `fry.pid=${dead}`, "--label", `fry.host=${hostname()}`];
    const started = spawnSync("docker", ["run", "-d", "--rm", "--name", stale, ...labels, "--network", "none", "--entrypoint", "sleep", IMAGE, "infinity"], { encoding: "utf8" });
    expect(started.status).toBe(0);
    try {
      const other = new DockerBackend({ workspace: ws, sessionId: `${sessionId}-b`, image: IMAGE });
      await other.before();
      expect(containerExists(stale)).toBe(false);
      // Ours belongs to a live process (this one), so it stays.
      expect(containerExists(backend.container)).toBe(true);
      await other.close();
      expect(containerExists(other.container)).toBe(false);
    } finally {
      spawnSync("docker", ["rm", "-f", stale], { stdio: "ignore" });
    }
  });

  it("removes the container on close", async () => {
    const other = new DockerBackend({ workspace: ws, sessionId: `${sessionId}-c`, image: IMAGE });
    const s = createToolState(ws, join(mkdtempSync(join(tmpdir(), "fry-exec-spill-")), "spill"));
    s.exec = other;
    const out = await bashTool.execute({ command: "echo up" }, context(s));
    expect(out.content).toContain("up");
    expect(containerExists(other.container)).toBe(true);
    await other.close();
    expect(containerExists(other.container)).toBe(false);
    await expect(other.before()).rejects.toThrow(/already removed/);
  });
});

// ── SSH ────────────────────────────────────────────────────────────
// A stand-in ssh runs its command locally in a temp "remote home"; rsync is real and uses it
// through -e, the way it would use ssh. No real host is ever contacted.

interface FakeSsh {
  ssh: string;
  home: string;
  log: string;
}

function fakeSsh(base: string): FakeSsh {
  const home = join(base, "remote-home");
  mkdirSync(home, { recursive: true });
  const log = join(base, "ssh.log");
  const ssh = join(base, "fake-ssh");
  writeFileSync(
    ssh,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${log}'
op=
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-p|-l|-i|-F|-O|-S|-E|-b|-c|-J|-L|-R|-D|-W|-w|-m|-Q|-e|-B|-I) [ "$1" = -O ] && op=$2; shift 2;;
    --) shift; break;;
    -*) shift;;
    *) break;;
  esac
done
shift
[ -n "$op" ] && exit 0
cd '${home}' || exit 255
# sshd starts the command as a session leader; so does this.
if command -v setsid >/dev/null; then exec setsid -w sh -c "$*"; fi
exec perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sh -c "$*"
`,
  );
  chmodSync(ssh, 0o755);
  return { ssh, home, log };
}

// The rsync that comes with macOS cannot do this; `fry doctor` says to install the usual one.
const openrsync = /openrsync/i.test(spawnSync("rsync", ["--version"], { encoding: "utf8" }).stdout ?? "");

describe.skipIf(openrsync)("ssh backend (stand-in ssh, real rsync)", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "fry-exec-ssh-")));
  const ws = join(base, "proj");
  const fake = fakeSsh(base);
  let backend: SshBackend;
  let state: ToolSessionState;
  let remote: string;

  beforeAll(() => {
    mkdirSync(join(ws, "sub"), { recursive: true });
    mkdirSync(join(ws, ".git"), { recursive: true });
    mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(ws, "build"), { recursive: true });
    writeFileSync(join(ws, "a.txt"), "alpha\n");
    writeFileSync(join(ws, "keep.txt"), "keep\n");
    writeFileSync(join(ws, "sub", "b.txt"), "beta\n");
    writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "x\n");
    writeFileSync(join(ws, "build", "out.js"), "built\n");
    writeFileSync(join(ws, ".gitignore"), "build/\n");
    backend = new SshBackend({ workspace: ws, host: "devbox", dir: "~/work", exclude: ["node_modules"], command: fake.ssh, runDir: join(base, "run") });
    remote = join(fake.home, backend.remoteDir);
    state = createToolState(ws, join(base, "spill"));
    state.exec = backend;
  });

  afterAll(async () => {
    await backend.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("pushes the workspace before a command, without .git, excludes or ignored files", async () => {
    const out = await bashTool.execute({ command: "cat a.txt sub/b.txt; pwd" }, context(state));
    expect(out.isError).toBe(false);
    expect(out.content).toBe(`alpha\nbeta\n${realpathSync(remote)}`);
    expect(existsSync(join(remote, "a.txt"))).toBe(true);
    expect(existsSync(join(remote, ".gitignore"))).toBe(true);
    expect(existsSync(join(remote, ".git"))).toBe(false);
    expect(existsSync(join(remote, "node_modules"))).toBe(false);
    expect(existsSync(join(remote, "build"))).toBe(false);
    // A shared connection, and no host-key options.
    const log = readFileSync(fake.log, "utf8");
    expect(log).toContain("ControlMaster=auto");
    expect(log).toContain(`ControlPath=${join(base, "run")}/cm-%C`);
    expect(log).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile/);
  });

  it("pulls back files the command created, but not ignored output", async () => {
    const out = await bashTool.execute({ command: "echo made > new.txt && mkdir -p gen build && echo g > gen/g.txt && echo r > build/remote-only.js; exit 2" }, context(state));
    expect(out.content).toContain("[exit code 2]");
    expect(readFileSync(join(ws, "new.txt"), "utf8")).toBe("made\n");
    expect(readFileSync(join(ws, "gen", "g.txt"), "utf8")).toBe("g\n");
    expect(existsSync(join(ws, "build", "remote-only.js"))).toBe(false);
    // The local ignored file was never sent and is not deleted by the push either.
    expect(existsSync(join(ws, "build", "out.js"))).toBe(true);
  });

  it("applies a remote deletion to a file unchanged locally", async () => {
    await bashTool.execute({ command: "rm a.txt && rm -r gen" }, context(state));
    expect(existsSync(join(ws, "a.txt"))).toBe(false);
    expect(existsSync(join(ws, "gen"))).toBe(false);
  });

  it("keeps a file deleted remotely when it was edited locally after the push", async () => {
    const local = join(ws, "keep.txt");
    const out = await bashTool.execute({ command: `rm keep.txt && sleep 0.05 && echo edited >> '${local}'` }, context(state));
    expect(readFileSync(local, "utf8")).toBe("keep\nedited\n");
    expect(out.content).toContain("Kept locally, though deleted on devbox");
    expect(out.content).toContain("keep.txt");
    // The next push puts it back on the remote side.
    await bashTool.execute({ command: "true" }, context(state));
    expect(readFileSync(join(remote, "keep.txt"), "utf8")).toBe("keep\nedited\n");
  });

  it("propagates local deletions on push and maps the working directory", async () => {
    rmSync(join(ws, "new.txt"));
    const moved = await bashTool.execute({ command: "test -e new.txt && echo still-there; cd sub" }, context(state));
    expect(moved.content).not.toContain("still-there");
    expect(state.shellCwd).toBe(join(ws, "sub"));
    const here = await bashTool.execute({ command: "pwd" }, context(state));
    expect(here.content).toBe(join(realpathSync(remote), "sub"));
    state.shellCwd = ws;
  });

  it("stops a timed-out command on the remote side", async () => {
    const pidFiles = () => readdirSync("/tmp").filter((f) => /^fry-[0-9a-f-]+\.pid$/.test(f));
    const before = new Set(pidFiles());
    const out = await bashTool.execute({ command: "sleep 331", timeout: 1 }, context(state));
    expect(out.content).toContain("[timed out after 1s]");
    const running = () => spawnSync("pgrep", ["-f", "^sleep 331$"], { encoding: "utf8" }).stdout.trim() !== "";
    expect(await waitFor(() => !running(), 5000)).toBe(true);
    // The killed wrapper could not remove its pid record; the final KILL does.
    expect(await waitFor(() => pidFiles().every((f) => before.has(f)), 6000)).toBe(true);
  }, 20_000);
});
