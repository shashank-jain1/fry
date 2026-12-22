import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildBwrapArgs, SANDBOX_PROXY_SOCKET, sandboxAvailable, type WrappedCommand, wrapCommand } from "../src/sandbox/bwrap.js";
import { DEFAULT_ALLOW_DOMAINS, domainAllowed, resolvePolicy, type SandboxConfig } from "../src/sandbox/policy.js";
import { AllowlistProxy, formatBlocked, isPrivateAddress } from "../src/sandbox/proxy.js";

/**
 * A made-up machine: a home folder with credentials in it, a workspace, a folder next to it, and the
 * sandbox's private temp folder. Kept out of /tmp where possible, because the sandbox replaces /tmp
 * and a path under it would be invisible for the wrong reason.
 */
function tempBase(): string {
  for (const dir of ["/var/tmp", tmpdir()]) {
    try {
      accessSync(dir, constants.W_OK);
      return realpathSync(mkdtempSync(join(dir, "fry-sbx-")));
    } catch {
      // try the next one
    }
  }
  throw new Error("no writable temp folder");
}

const base = tempBase();
const outsideTmp = !base.startsWith("/tmp/");
const home = join(base, "home");
const workspace = join(base, "ws");
const outside = join(base, "outside");
const tmpDir = join(base, "tmp");
const keyFile = join(base, "config", "auth.json");

function layout(): void {
  rmSync(base, { recursive: true, force: true });
  for (const dir of [join(home, ".ssh"), join(home, ".aws"), join(home, "notes"), workspace, outside, tmpDir, join(base, "config")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(home, ".ssh", "id_rsa"), "FAKE PRIVATE KEY\n");
  writeFileSync(join(home, ".npmrc"), "//registry.npmjs.org/:_authToken=fake\n");
  writeFileSync(join(home, "notes", "todo.txt"), "plain file\n");
  writeFileSync(keyFile, '{"key":"fake"}\n');
  mkdirSync(join(workspace, ".git", "hooks"), { recursive: true });
  writeFileSync(join(workspace, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
  mkdirSync(join(workspace, ".fry"));
  writeFileSync(join(workspace, ".fry", "settings.json"), "{}\n");
}

function policyFor(config: SandboxConfig = {}, extra: { readOnlyWorkspace?: boolean } = {}) {
  return resolvePolicy(config, { workspace, home, tmpDir, secretFiles: [keyFile], ...extra });
}

beforeEach(layout);
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("resolvePolicy", () => {
  it("fills in the defaults", () => {
    const policy = policyFor();
    expect(policy.enabled).toBe(true);
    expect(policy.network).toBe("allowlist");
    expect(policy.allowDomains).toEqual([...DEFAULT_ALLOW_DOMAINS]);
    expect(policy.workspace).toBe(workspace);
    expect(policy.readOnlyWorkspace).toBe(false);
    expect(policy.write).toEqual([]);
    for (const p of [".ssh", ".aws", ".gnupg", ".config/gcloud", ".docker/config.json", ".npmrc", ".claude", ".codex"]) {
      expect(policy.denyRead).toContain(join(home, p));
    }
    expect(policy.denyRead).toContain(keyFile);
    expect(policy.readOnly).toEqual([join(workspace, ".git", "hooks"), join(workspace, ".git", "config"), join(workspace, ".fry")]);
  });

  it("adds the user's settings, expanding ~ and relative paths", () => {
    const policy = policyFor({
      enabled: false,
      network: "off",
      allowDomains: ["example.com", " *.internal.test ", "github.com"],
      write: ["~/.cache/build", "dist", outside],
      denyRead: ["~/notes", "secrets"],
    });
    expect(policy.enabled).toBe(false);
    expect(policy.network).toBe("off");
    expect(policy.allowDomains).toEqual([...DEFAULT_ALLOW_DOMAINS, "example.com", "*.internal.test"]);
    expect(policy.write).toEqual([join(home, ".cache", "build"), join(workspace, "dist"), outside]);
    expect(policy.denyRead).toContain(join(home, "notes"));
    expect(policy.denyRead).toContain(join(workspace, "secrets"));
  });

  it("lets a default give way to a folder the user chose, but never Fry's key file", () => {
    const policy = policyFor({ write: ["~/.npmrc", keyFile] });
    expect(policy.denyRead).not.toContain(join(home, ".npmrc"));
    expect(policy.denyRead).toContain(join(home, ".ssh"));
    expect(policy.denyRead).toContain(keyFile);
    const inClaude = resolvePolicy({}, { workspace: join(home, ".ssh"), home, tmpDir });
    expect(inClaude.denyRead).not.toContain(join(home, ".ssh"));
  });

  it("resolves symlinks", () => {
    symlinkSync(join(home, "notes"), join(home, ".kube"));
    expect(policyFor().denyRead).toContain(join(home, "notes"));
  });

  it("keeps nothing in the workspace writable in plan mode", () => {
    const policy = policyFor({ write: ["dist", outside] }, { readOnlyWorkspace: true });
    expect(policy.readOnlyWorkspace).toBe(true);
    expect(policy.write).toEqual([outside]);
  });

  it("makes the real git folder of a linked worktree writable, hooks excepted", () => {
    const main = join(base, "main");
    mkdirSync(join(main, ".git", "worktrees", "ws", "x"), { recursive: true });
    mkdirSync(join(main, ".git", "hooks"));
    // A real git folder: anything else named by a .git file is refused.
    mkdirSync(join(main, ".git", "objects"));
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
    rmSync(join(workspace, ".git"), { recursive: true });
    writeFileSync(join(workspace, ".git"), `gitdir: ${join(main, ".git", "worktrees", "ws")}\n`);
    writeFileSync(join(main, ".git", "worktrees", "ws", "commondir"), "../..\n");
    const policy = policyFor();
    expect(policy.write).toEqual([join(main, ".git")]);
    expect(policy.readOnly).toContain(join(main, ".git", "hooks"));
    expect(policy.readOnly).toContain(join(main, ".git", "config"));
    expect(policyFor({}, { readOnlyWorkspace: true }).write).toEqual([]);
  });
});

describe("domainAllowed", () => {
  const list = ["github.com", "*.githubusercontent.com", ".npmjs.org", "example.com:8443", "127.0.0.1:3000", "[::1]:9000", "*", "bad host"];

  it("matches exact names, ignoring case and a trailing dot", () => {
    expect(domainAllowed("github.com", list)).toBe(true);
    expect(domainAllowed("GitHub.COM.", list)).toBe(true);
    expect(domainAllowed("api.github.com", list)).toBe(false);
    expect(domainAllowed("evilgithub.com", list)).toBe(false);
    expect(domainAllowed("github.com.evil.test", list)).toBe(false);
    expect(domainAllowed("", list)).toBe(false);
  });

  it("matches subdomains for *. and leading-dot entries, but not the bare name", () => {
    expect(domainAllowed("raw.githubusercontent.com", list)).toBe(true);
    expect(domainAllowed("a.b.githubusercontent.com", list)).toBe(true);
    expect(domainAllowed("githubusercontent.com", list)).toBe(false);
    expect(domainAllowed("xgithubusercontent.com", list)).toBe(false);
    expect(domainAllowed("registry.npmjs.org", list)).toBe(true);
    expect(domainAllowed("npmjs.org", list)).toBe(false);
  });

  it("allows ports 80 and 443 unless the entry names a port", () => {
    expect(domainAllowed("github.com", list, 443)).toBe(true);
    expect(domainAllowed("github.com", list, 80)).toBe(true);
    expect(domainAllowed("github.com", list, 22)).toBe(false);
    expect(domainAllowed("example.com", list, 8443)).toBe(true);
    expect(domainAllowed("example.com", list, 443)).toBe(false);
    expect(domainAllowed("example.com", list)).toBe(true);
    expect(domainAllowed("127.0.0.1", list, 3000)).toBe(true);
    expect(domainAllowed("127.0.0.1", list, 3001)).toBe(false);
    expect(domainAllowed("[::1]", list, 9000)).toBe(true);
    expect(domainAllowed("::1", list, 9000)).toBe(true);
  });

  it("never treats a bare * as everything", () => {
    expect(domainAllowed("anything.test", list)).toBe(false);
    expect(domainAllowed("host", ["*"])).toBe(false);
  });

  it("covers the default registries and code hosts", () => {
    for (const host of ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "github.com", "static.crates.io", "proxy.golang.org"]) {
      expect(domainAllowed(host, DEFAULT_ALLOW_DOMAINS, 443)).toBe(true);
    }
    expect(domainAllowed("example.com", DEFAULT_ALLOW_DOMAINS, 443)).toBe(false);
  });
});

describe("buildBwrapArgs", () => {
  const has = (args: string[], ...run: string[]) =>
    args.some((_, i) => run.every((value, j) => args[i + j] === value));
  const at = (args: string[], ...run: string[]) =>
    args.findIndex((_, i) => run.every((value, j) => args[i + j] === value));

  it("lays out the file system: read-only root, private /tmp, writable workspace", () => {
    const args = buildBwrapArgs(policyFor({ network: "off" }), { cwd: workspace });
    expect(args.slice(0, 9)).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run"]);
    expect(has(args, "--bind", tmpDir, "/tmp")).toBe(true);
    expect(has(args, "--bind", workspace, workspace)).toBe(true);
    for (const flag of ["--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--die-with-parent", "--new-session"]) {
      expect(args).toContain(flag);
    }
    expect(args.slice(-2)).toEqual(["--chdir", workspace]);
  });

  it("hides credential folders and files that exist, and skips the ones that do not", () => {
    const args = buildBwrapArgs(policyFor(), { cwd: workspace });
    expect(has(args, "--perms", "0000", "--tmpfs", join(home, ".ssh"))).toBe(true);
    expect(has(args, "--remount-ro", join(home, ".ssh"))).toBe(true);
    expect(has(args, "--ro-bind", "/dev/null", join(home, ".npmrc"))).toBe(true);
    expect(has(args, "--ro-bind", "/dev/null", keyFile)).toBe(true);
    expect(args).not.toContain(join(home, ".gnupg"));
    expect(args).not.toContain(join(home, ".docker", "config.json"));
  });

  it("puts the protected paths back read-only after the workspace", () => {
    const args = buildBwrapArgs(policyFor(), { cwd: workspace });
    const ws = at(args, "--bind", workspace, workspace);
    expect(at(args, "--ro-bind", join(workspace, ".git", "hooks"), join(workspace, ".git", "hooks"))).toBeGreaterThan(ws);
    expect(at(args, "--ro-bind", join(workspace, ".fry"), join(workspace, ".fry"))).toBeGreaterThan(ws);
    // .git itself is pinned as a mount point, so it cannot be moved aside.
    const git = at(args, "--bind", join(workspace, ".git"), join(workspace, ".git"));
    expect(git).toBeGreaterThan(ws);
    expect(at(args, "--ro-bind", join(workspace, ".git", "hooks"), join(workspace, ".git", "hooks"))).toBeGreaterThan(git);
    rmSync(join(workspace, ".fry"), { recursive: true });
    expect(buildBwrapArgs(policyFor(), { cwd: workspace })).not.toContain(join(workspace, ".fry"));
    // Nothing to pin when the workspace is read-only anyway.
    const plan = buildBwrapArgs(policyFor({}, { readOnlyWorkspace: true }), { cwd: workspace });
    expect(has(plan, "--bind", join(workspace, ".git"), join(workspace, ".git"))).toBe(false);
  });

  it("mounts the workspace read-only in plan mode", () => {
    const args = buildBwrapArgs(policyFor({}, { readOnlyWorkspace: true }), { cwd: workspace });
    expect(has(args, "--ro-bind", workspace, workspace)).toBe(true);
    expect(has(args, "--bind", workspace, workspace)).toBe(false);
  });

  it("binds extra writable paths that exist", () => {
    mkdirSync(join(home, "cache"));
    const file = join(outside, "cwd-file");
    writeFileSync(file, "");
    const args = buildBwrapArgs(policyFor({ write: ["~/cache", "~/missing"] }), { cwd: workspace, extraWrite: [file, join(outside, "nope")] });
    expect(has(args, "--bind", join(home, "cache"), join(home, "cache"))).toBe(true);
    expect(has(args, "--bind", file, file)).toBe(true);
    expect(has(args, "--bind", tmpDir, tmpDir)).toBe(true);
    expect(args).not.toContain(join(home, "missing"));
    expect(args).not.toContain(join(outside, "nope"));
  });

  it("shares the network only when it is on", () => {
    expect(buildBwrapArgs(policyFor({ network: "on" }), { cwd: workspace })).not.toContain("--unshare-net");
    expect(buildBwrapArgs(policyFor({ network: "off" }), { cwd: workspace })).toContain("--unshare-net");
    const args = buildBwrapArgs(policyFor({ network: "allowlist" }), { cwd: workspace, proxySocket: "/somewhere/p.sock" });
    expect(args).toContain("--unshare-net");
    expect(has(args, "--ro-bind", "/somewhere/p.sock", SANDBOX_PROXY_SOCKET)).toBe(true);
  });

  it("lets the more specific rule win", () => {
    // A workspace inside a credential folder stays reachable; the rest of the folder does not.
    const nested = join(home, ".aws", "project");
    mkdirSync(nested);
    const inside = buildBwrapArgs(resolvePolicy({}, { workspace: nested, home, tmpDir }), { cwd: nested });
    const deny = at(inside, "--perms", "0555", "--tmpfs", join(home, ".aws"));
    expect(deny).toBeGreaterThan(-1);
    expect(at(inside, "--bind", nested, nested)).toBeGreaterThan(deny);
    expect(inside.indexOf("--remount-ro")).toBeGreaterThan(at(inside, "--bind", nested, nested));

    // A credential folder inside a writable folder is still hidden.
    const wide = buildBwrapArgs(policyFor({ write: ["~"] }), { cwd: workspace });
    expect(at(wide, "--perms", "0000", "--tmpfs", join(home, ".ssh"))).toBeGreaterThan(at(wide, "--bind", home, home));

    // On the same path, unreadable beats writable and read-only.
    const same = buildBwrapArgs(policyFor({ write: ["~/notes"], denyRead: ["~/notes", ".fry"] }), { cwd: workspace });
    expect(at(same, "--perms", "0000", "--tmpfs", join(home, "notes"))).toBeGreaterThan(at(same, "--bind", join(home, "notes"), join(home, "notes")));
    expect(has(same, "--ro-bind", join(workspace, ".fry"), join(workspace, ".fry"))).toBe(false);
    expect(has(same, "--tmpfs", join(workspace, ".fry"))).toBe(true);
  });
});

describe("wrapCommand", () => {
  it("runs the script as it is when there is no proxy", () => {
    const wrapped = wrapCommand(policyFor({ network: "off" }), "echo hi\nexit 3", { cwd: workspace, bwrapPath: "/opt/bwrap" });
    expect(wrapped.file).toBe("/opt/bwrap");
    expect(wrapped.args.slice(-4)).toEqual(["--", "bash", "-c", "echo hi\nexit 3"]);
    expect(wrapped.env.TMPDIR).toBe("/tmp");
    expect(wrapped.env.HTTP_PROXY).toBeUndefined();
  });

  it("refuses allowlist mode without a proxy", () => {
    expect(() => wrapCommand(policyFor(), "true", { cwd: workspace })).toThrow(/proxy socket/);
  });

  it("starts the bridge and points the usual tools at it", () => {
    const wrapped = wrapCommand(policyFor(), "echo 'it''s' \"$1\"", {
      cwd: workspace,
      proxySocket: "/somewhere/p.sock",
      proxyPort: 4000,
      env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x" },
    });
    const [dashes, bash, c, bridge, name, script] = wrapped.args.slice(-6);
    expect([dashes, bash, c, name]).toEqual(["--", "bash", "-c", "fry-sandbox"]);
    expect(script).toBe("echo 'it''s' \"$1\"");
    expect(bridge).toContain(`TCP-LISTEN:4000,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${SANDBOX_PROXY_SOCKET}`);
    expect(bridge).toContain('exec bash -c "$1"');
    const url = "http://127.0.0.1:4000";
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "npm_config_proxy", "npm_config_https_proxy", "PIP_PROXY", "CARGO_HTTP_PROXY"]) {
      expect(wrapped.env[name]).toBe(url);
    }
    expect(wrapped.env.NO_PROXY).toContain("localhost");
    expect(wrapped.env.GIT_CONFIG_COUNT).toBe("2");
    expect(wrapped.env.GIT_CONFIG_KEY_1).toBe("http.proxy");
    expect(wrapped.env.GIT_CONFIG_VALUE_1).toBe(url);
    expect(wrapped.env.GIT_CONFIG_KEY_0).toBeUndefined(); // the caller's own entry is left alone
  });
});

describe("sandboxAvailable", () => {
  it("says why when bubblewrap is missing", async () => {
    const result = await sandboxAvailable({ bwrapPath: join(base, "no-such-bwrap") });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(/bubblewrap was not found.*install/i);
  });

  it("explains blocked user namespaces", async () => {
    const fake = join(base, "fake-bwrap");
    writeFileSync(fake, "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n", { mode: 0o755 });
    const result = await sandboxAvailable({ bwrapPath: fake });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(/uid map: Permission denied/);
    expect(result.ok ? "" : result.reason).toMatch(/kernel\.apparmor_restrict_unprivileged_userns/);
  });

  it("needs socat for allowlist mode only", async () => {
    const fake = join(base, "ok-bwrap");
    writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const missing = join(base, "no-such-socat");
    expect(await sandboxAvailable({ bwrapPath: fake, socatPath: missing, network: "off" })).toEqual({ ok: true, socat: false });
    const result = await sandboxAvailable({ bwrapPath: fake, socatPath: missing, network: "allowlist" });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(/socat was not found/);
  });
});

describe("isPrivateAddress", () => {
  it("knows local and private ranges", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "not-an-address"]) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "140.82.112.3", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });
});

/** A server on the host's loopback, standing in for "the internet" and for a local service. */
let origin: Server;
let originPort = 0;
const seen: string[] = [];

beforeAll(async () => {
  origin = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} host=${req.headers.host}`);
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => res.end(`hello from host${body ? `, got ${body}` : ""}\n`));
  });
  await new Promise<void>((done) => origin.listen(0, "127.0.0.1", done));
  originPort = (origin.address() as AddressInfo).port;
});
afterAll(() => origin.close());

interface Reply {
  status: number;
  body: string;
}

function viaProxy(socketPath: string, method: string, url: string, body?: string): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ socketPath, agent: false, method, path: url, headers: { host: new URL(url).host } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk: string) => {
        text += chunk;
      });
      res.on("end", () => done({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

/** CONNECT, then one HTTP request through the tunnel. A refusal comes back as the reply to the CONNECT itself. */
function tunnel(socketPath: string, target: string): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ socketPath, agent: false, method: "CONNECT", path: target });
    req.on("error", fail);
    req.on("connect", (res, socket, head) => {
      const status = res.statusCode ?? 0;
      let text = head.toString("utf8");
      socket.setEncoding("utf8").on("data", (chunk: string) => {
        text += chunk;
      });
      socket.on("error", () => {});
      socket.on("close", () => done({ status, body: text }));
      if (status === 200) socket.write("GET /tunnelled HTTP/1.1\r\nHost: origin\r\nConnection: close\r\n\r\n");
    });
    req.end();
  });
}

describe("AllowlistProxy", () => {
  let proxy: AllowlistProxy | undefined;
  const socketPath = join(base, "proxy", "p.sock");
  const lookups: string[] = [];
  const lookup = async (host: string) => {
    lookups.push(host);
    return host === "public.test" ? ["93.184.216.34"] : ["127.0.0.1"];
  };
  const start = async (options: ConstructorParameters<typeof AllowlistProxy>[0]) => {
    proxy = new AllowlistProxy(options);
    await proxy.start(socketPath);
    return proxy;
  };

  beforeEach(() => {
    lookups.length = 0;
    seen.length = 0;
  });
  afterEach(async () => {
    await proxy?.stop();
    proxy = undefined;
  });

  it("forwards plain HTTP to an allowed host", async () => {
    await start({ allowDomains: [`127.0.0.1:${originPort}`] });
    const reply = await viaProxy(socketPath, "GET", `http://127.0.0.1:${originPort}/a?b=1`);
    expect(reply).toEqual({ status: 200, body: "hello from host\n" });
    expect(seen).toEqual([`GET /a?b=1 host=127.0.0.1:${originPort}`]);
    const posted = await viaProxy(socketPath, "POST", `http://127.0.0.1:${originPort}/up`, "data");
    expect(posted.body).toBe("hello from host, got data\n");
    expect(proxy?.blocked).toEqual([]);
  });

  it("tunnels CONNECT to an allowed host", async () => {
    await start({ allowDomains: [`127.0.0.1:${originPort}`] });
    const reply = await tunnel(socketPath, `127.0.0.1:${originPort}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toContain("hello from host");
    expect(seen).toEqual(["GET /tunnelled host=origin"]);
  });

  it("refuses other hosts with a 403 that says what to do, without looking them up", async () => {
    await start({ allowDomains: ["allowed.test"], lookup });
    const message = "blocked by Fry sandbox: example.com is not on the allowlist (add it to sandbox.allowDomains)\n";
    expect(await viaProxy(socketPath, "GET", "http://example.com/")).toEqual({ status: 403, body: message });
    expect(await tunnel(socketPath, "example.com:443")).toEqual({ status: 403, body: message });
    expect(await tunnel(socketPath, "other.test:443")).toMatchObject({ status: 403 });
    expect(lookups).toEqual([]);
    expect(seen).toEqual([]);
    expect(proxy?.blocked).toEqual([
      { host: "example.com", count: 2, reason: "not-allowed" },
      { host: "other.test", count: 1, reason: "not-allowed" },
    ]);
    const taken = proxy?.takeBlocked() ?? [];
    expect(taken).toHaveLength(2);
    expect(proxy?.takeBlocked()).toEqual([]);
    expect(formatBlocked(taken)).toBe(
      "[sandbox blocked network access: example.com is not on the allowlist (2 times); add it to sandbox.allowDomains; other.test is not on the allowlist; add it to sandbox.allowDomains]",
    );
    expect(formatBlocked([])).toBe("");
  });

  it("allows only ports 80 and 443 unless the entry names the port", async () => {
    await start({ allowDomains: ["allowed.test"], allowPrivate: ["allowed.test"], lookup });
    const reply = await tunnel(socketPath, `allowed.test:${originPort}`);
    expect(reply.status).toBe(403);
    expect(reply.body).toContain(`add allowed.test:${originPort} to sandbox.allowDomains`);
    expect(lookups).toEqual([]);
    expect(proxy?.takeBlocked()).toEqual([{ host: `allowed.test:${originPort}`, count: 1, reason: "port" }]);
  });

  it("refuses a name that resolves to a local address unless that is allowed", async () => {
    await start({ allowDomains: [`rebind.test:${originPort}`, `intranet.test:${originPort}`], allowPrivate: ["intranet.test"], lookup });
    const refused = await viaProxy(socketPath, "GET", `http://rebind.test:${originPort}/`);
    expect(refused.status).toBe(403);
    expect(refused.body).toBe("blocked by Fry sandbox: rebind.test resolves to a private or local address (127.0.0.1)\n");
    expect(seen).toEqual([]);
    expect(proxy?.takeBlocked()).toEqual([{ host: "rebind.test", count: 1, reason: "private-address" }]);

    const allowed = await viaProxy(socketPath, "GET", `http://intranet.test:${originPort}/x`);
    expect(allowed).toEqual({ status: 200, body: "hello from host\n" });
    expect(seen).toEqual([`GET /x host=intranet.test:${originPort}`]);
  });

  it("answers bad requests without falling over", async () => {
    await start({ allowDomains: [`127.0.0.1:${originPort}`] });
    expect((await viaProxy(socketPath, "GET", "http://127.0.0.1:1/")).status).toBe(403);
    const direct = await new Promise<number>((done, fail) => {
      request({ socketPath, agent: false, path: "/not-a-proxy-request" }, (res) => done(res.resume().statusCode ?? 0)).on("error", fail).end();
    });
    expect(direct).toBe(400);
    expect((await tunnel(socketPath, "no-port")).status).toBe(400);
    // Garbage, and a client that hangs up half way.
    const { connect } = await import("node:net");
    await new Promise<void>((done) => {
      const raw = connect(socketPath, () => raw.end("\x00\x01 nonsense\r\n\r\n"));
      raw.on("error", () => done());
      raw.on("close", () => done());
      raw.resume();
    });
    await new Promise<void>((done) => {
      const raw = connect(socketPath, () => {
        raw.write(`CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\n\r\n`);
        raw.once("data", () => raw.destroy());
      });
      raw.on("close", () => done());
    });
    expect((await viaProxy(socketPath, "GET", `http://127.0.0.1:${originPort}/still-up`)).status).toBe(200);
  });

  it("reports a host it cannot reach", async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((done) => closed.close(done));
    await start({ allowDomains: [`127.0.0.1:${port}`] });
    expect((await viaProxy(socketPath, "GET", `http://127.0.0.1:${port}/`)).status).toBe(502);
    expect((await tunnel(socketPath, `127.0.0.1:${port}`)).status).toBe(502);
    expect(proxy?.blocked).toEqual([]);
  });

  it("removes its socket when stopped, and takes over a stale one", async () => {
    await start({ allowDomains: [] });
    expect(existsSync(socketPath)).toBe(true);
    expect(proxy?.socketPath).toBe(socketPath);
    await proxy?.stop();
    expect(existsSync(socketPath)).toBe(false);
    await start({ allowDomains: [] });
    await proxy?.stop();
    await proxy?.stop();
  });
});

const available = (await sandboxAvailable()).ok;
const hasSocat = available && (await sandboxAvailable({ network: "allowlist" })).ok;
const hasCurl = spawnSync("curl", ["--version"]).status === 0;

interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
}

/** Spawn the way the bash tool does: own process group, output merged. */
function start(wrapped: WrappedCommand, cwd = workspace) {
  const child = spawn(wrapped.file, wrapped.args, {
    cwd,
    env: { ...process.env, HOME: home, ...wrapped.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    out += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    out += chunk;
  });
  const done = new Promise<Result>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, out }));
  });
  return { child, done, output: () => out };
}

function run(script: string, config: SandboxConfig = { network: "off" }, extra: { readOnlyWorkspace?: boolean; extraWrite?: string[]; proxySocket?: string; proxyPort?: number } = {}) {
  const { readOnlyWorkspace, ...opts } = extra;
  const policy = policyFor(config, readOnlyWorkspace === undefined ? {} : { readOnlyWorkspace });
  return start(wrapCommand(policy, script, { cwd: workspace, ...opts })).done;
}

describe.skipIf(!available)("in a real sandbox", () => {
  it("writes inside the workspace and keeps the script's exit status", async () => {
    const result = await run("echo hi > made.txt && cat made.txt; echo to-stderr >&2; exit 7");
    expect(result).toEqual({ code: 7, signal: null, out: expect.stringContaining("hi\n") });
    expect(result.out).toContain("to-stderr");
    expect(readFileSync(join(workspace, "made.txt"), "utf8")).toBe("hi\n");
    expect((await run("true")).code).toBe(0);
    expect((await run("kill -TERM $$")).code).toBe(128 + 15);
  });

  it("cannot write outside the workspace", async () => {
    const target = join(outside, "escaped.txt");
    const result = await run(`echo no > ${target}; echo "status=$?"; touch ${join(home, "notes", "x")}; echo "status=$?"`);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(home, "notes", "x"))).toBe(false);
    expect(result.out).toContain("status=1\n");
    expect(result.out).not.toContain("status=0");
    if (outsideTmp) expect(result.out).toContain("Read-only file system");
  });

  it("cannot read credential folders or files", async () => {
    const result = await run(
      [
        `cat ${join(home, ".ssh", "id_rsa")}; echo "ssh=$?"`,
        `ls ${join(home, ".ssh")}; echo "ls=$?"`,
        `cat ${join(home, ".npmrc")}; echo "npmrc=$?"`,
        `cat ${keyFile}; echo "key=$?"`,
        `cat ${join(home, "notes", "todo.txt")}; echo "notes=$?"`,
        `chmod 700 ${join(home, ".ssh")}; echo "chmod=$?"`,
      ].join("\n"),
    );
    expect(result.out).not.toContain("FAKE PRIVATE KEY");
    expect(result.out).not.toContain("authToken");
    expect(result.out).not.toContain('"key"');
    expect(result.out).toContain("ssh=1\n");
    expect(result.out).toContain("ls=2\n");
    expect(result.out).toContain("npmrc=1\n");
    expect(result.out).toContain("key=1\n");
    expect(result.out).toContain("chmod=1\n");
    if (outsideTmp) {
      expect(result.out).toContain("plain file\nnotes=0\n");
      expect(result.out).toContain("id_rsa: Permission denied");
    }
  });

  it("honours sandbox.write and sandbox.denyRead", async () => {
    writeFileSync(join(workspace, "private.txt"), "keep out\n");
    const result = await run(`echo yes > ${join(outside, "allowed.txt")}; echo "write=$?"; cat private.txt; echo "read=$?"`, {
      network: "off",
      write: [outside],
      denyRead: ["private.txt"],
    });
    expect(result.out).toContain("write=0\n");
    expect(result.out).toContain("read=1\n");
    expect(result.out).not.toContain("keep out");
    expect(readFileSync(join(outside, "allowed.txt"), "utf8")).toBe("yes\n");
  });

  it("makes the workspace read-only in plan mode", async () => {
    writeFileSync(join(workspace, "kept.txt"), "before\n");
    const result = await run('echo changed > kept.txt; echo "status=$?"; echo new > new.txt; echo "status=$?"; cat kept.txt; echo ok > /tmp/scratch && echo tmp-ok', { network: "off" }, { readOnlyWorkspace: true });
    expect(result.out).toContain("Read-only file system");
    expect(result.out).not.toContain("status=0");
    expect(result.out).toContain("before\n");
    expect(result.out).toContain("tmp-ok");
    expect(readFileSync(join(workspace, "kept.txt"), "utf8")).toBe("before\n");
    expect(existsSync(join(workspace, "new.txt"))).toBe(false);
  });

  it("keeps git hooks and Fry's project settings read-only, the rest of .git writable", async () => {
    const result = await run(
      [
        'echo evil > .git/hooks/pre-commit; echo "hook=$?"',
        'echo evil > .git/hooks/post-checkout; echo "newhook=$?"',
        'echo \'{"mode":"full"}\' > .fry/settings.json; echo "settings=$?"',
        'echo ref > .git/HEAD; echo "head=$?"',
        // Moving the folders aside to put writable ones in their place must not work either.
        'mv .git .git.old; echo "mvgit=$?"; mv .git/hooks .git/hooks.old; echo "mvhooks=$?"; mv .fry .fry.old; echo "mvfry=$?"',
      ].join("\n"),
    );
    for (const moved of ["mvgit=1\n", "mvhooks=1\n", "mvfry=1\n"]) expect(result.out).toContain(moved);
    expect(readdirSync(workspace).sort()).toEqual([".fry", ".git"]);
    expect(result.out).toContain("hook=1\n");
    expect(result.out).toContain("newhook=1\n");
    expect(result.out).toContain("settings=1\n");
    expect(result.out).toContain("head=0\n");
    expect(readFileSync(join(workspace, ".git", "hooks", "pre-commit"), "utf8")).toBe("#!/bin/sh\n");
    expect(readFileSync(join(workspace, ".fry", "settings.json"), "utf8")).toBe("{}\n");
  });

  it("gives the command a private /tmp and an empty /run", async () => {
    const uid = process.getuid?.() ?? 0;
    const result = await run(
      `echo scratch > /tmp/note; echo "TMPDIR=$TMPDIR"; mktemp >/dev/null && echo mktemp-ok; ls -A /run/user/${uid} | wc -l; ls /run; [ -e /run/docker.sock ] && echo docker-visible; echo "pid=$$"`,
    );
    expect(result.out).toContain("TMPDIR=/tmp\n");
    expect(result.out).toContain("mktemp-ok");
    expect(result.out).toContain("\n0\nuser\n");
    expect(result.out).not.toContain("docker-visible");
    expect(result.out).toMatch(/pid=[1-9]\n/); // its own PID namespace
    expect(readFileSync(join(tmpDir, "note"), "utf8")).toBe("scratch\n");
  });

  it("lets the bash tool record the final directory", async () => {
    mkdirSync(join(workspace, "sub"));
    // The way bash.ts builds its script, with the file in the sandbox's temp folder …
    const inTmp = join(tmpDir, "fry-cwd-1");
    const script = (file: string) => `exec 2>&1\ncd sub && false\n__fry_status=$?\npwd -P >| '${file}' 2>/dev/null\nexit $__fry_status\n`;
    for (const network of ["off", "on"] as const) {
      rmSync(inTmp, { force: true });
      expect((await run(script(inTmp), { network })).code).toBe(1);
      expect(readFileSync(inTmp, "utf8").trim()).toBe(join(workspace, "sub"));
    }
    // … or anywhere else, created first and passed as extraWrite.
    const elsewhere = join(outside, "fry-cwd-2");
    writeFileSync(elsewhere, "");
    expect((await run(script(elsewhere), { network: "off" }, { extraWrite: [elsewhere] })).code).toBe(1);
    expect(readFileSync(elsewhere, "utf8").trim()).toBe(join(workspace, "sub"));
  });

  it("has no network when it is off, and the host's when it is on", async () => {
    const probe = `if (exec 3<>/dev/tcp/127.0.0.1/${originPort}) 2>/dev/null; then echo reached; else echo unreachable; fi`;
    expect((await run(probe, { network: "off" })).out).toBe("unreachable\n");
    expect((await run(probe, { network: "on" })).out).toBe("reached\n");
    if (hasCurl) {
      const off = await run(`curl -sS -m 5 http://127.0.0.1:${originPort}/; echo "curl=$?"`, { network: "off" });
      expect(off.out).not.toContain("hello from host");
      expect(off.out).toContain("curl=7\n");
      expect((await run(`curl -sS -m 5 http://127.0.0.1:${originPort}/`, { network: "on" })).out).toBe("hello from host\n");
    }
  });

  it("stops promptly when its process group is killed", async () => {
    const running = start(
      wrapCommand(policyFor({ network: "off" }), "echo ready; (while :; do date +%s%N > tick; sleep 0.05; done) & sleep 60 & wait", { cwd: workspace }),
    );
    await waitFor(() => running.output().includes("ready") && existsSync(join(workspace, "tick")));
    const before = Date.now();
    process.kill(-running.child.pid!, "SIGTERM");
    const result = await running.done;
    expect(Date.now() - before).toBeLessThan(2000);
    expect(result.signal).toBe("SIGTERM");
    // Nothing inside is still running: the file the loop kept rewriting stays as it is.
    await sleep(200);
    const tick = readFileSync(join(workspace, "tick"), "utf8");
    await sleep(300);
    expect(readFileSync(join(workspace, "tick"), "utf8")).toBe(tick);
  });

  describe.skipIf(!hasSocat)("with the allowlist proxy", () => {
    const socketPath = join(base, "proxy", "p.sock");
    const proxyPort = 39213;
    let proxy: AllowlistProxy;
    const allowlist = (script: string) => run(script, { network: "allowlist" }, { proxySocket: socketPath, proxyPort });
    /** One request through the bridge with nothing but bash. */
    const get = (url: string) =>
      `exec 3<>/dev/tcp/127.0.0.1/${proxyPort} && printf 'GET ${url} HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n' >&3 && cat <&3`;

    beforeEach(async () => {
      seen.length = 0;
      proxy = new AllowlistProxy({ allowDomains: [`127.0.0.1:${originPort}`] });
      await proxy.start(socketPath);
    });
    afterEach(() => proxy.stop());

    it("reaches an allowed host through the proxy and nothing directly", async () => {
      const result = await allowlist(
        `${get(`http://127.0.0.1:${originPort}/through`)}; echo; if (exec 4<>/dev/tcp/127.0.0.1/${originPort}) 2>/dev/null; then echo direct; else echo no-direct; fi; echo "proxy=$HTTPS_PROXY"; exit 5`,
      );
      expect(result.out).toContain("HTTP/1.1 200 OK");
      expect(result.out).toContain("hello from host");
      expect(result.out).toContain("no-direct\n");
      expect(result.out).toContain(`proxy=http://127.0.0.1:${proxyPort}\n`);
      expect(result.code).toBe(5);
      expect(seen).toEqual([`GET /through host=127.0.0.1:${originPort}`]);
      expect(proxy.takeBlocked()).toEqual([]);
    });

    it("gets a 403 that explains itself for any other host, and the proxy remembers it", async () => {
      const result = await allowlist(`${get("http://example.com/")}; ${get("http://example.com/again")}`);
      expect(result.out).toContain("HTTP/1.1 403 Forbidden");
      expect(result.out).toContain("blocked by Fry sandbox: example.com is not on the allowlist (add it to sandbox.allowDomains)");
      expect(seen).toEqual([]);
      const blocked = proxy.takeBlocked();
      expect(blocked).toEqual([{ host: "example.com", count: 2, reason: "not-allowed" }]);
      expect(formatBlocked(blocked)).toContain("example.com is not on the allowlist");
      expect(proxy.takeBlocked()).toEqual([]);
    });

    it.skipIf(!hasCurl)("works for tools that follow the proxy variables", async () => {
      const result = await allowlist(
        [
          `curl -sS -m 10 --noproxy '' http://127.0.0.1:${originPort}/curl`,
          `curl -sS -m 10 -o /dev/null -w 'http=%{http_code}\\n' http://example.com/`,
          `curl -sS -m 10 https://example.org/; echo "https=$?"`,
        ].join("\n"),
      );
      expect(result.out).toContain("hello from host\n");
      expect(result.out).toContain("http=403\n");
      expect(result.out).toMatch(/CONNECT tunnel failed, response 403/);
      expect(result.out).toMatch(/https=[1-9]\d*\n/);
      expect(proxy.takeBlocked().map((b) => b.host).sort()).toEqual(["example.com", "example.org"]);
    });

    it("leaves no bridge behind", async () => {
      expect((await allowlist("sleep 30 & echo started")).out).toBe("started\n");
      await waitFor(() => spawnSync("pgrep", ["-f", `TCP-LISTEN:${proxyPort},`]).status !== 0);
      expect(readdirSync(tmpDir).filter((name) => name.includes("proxy"))).toEqual([]);
    });
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await sleep(20);
  }
}
