import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { formatChecks, runDoctor, type DoctorContext } from "../src/doctor.js";
import { installTarball, newer, switchTo, updateCommand, updateNotice } from "../src/update.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

/** A tiny stand-in release tarball: fry-<v>/RELEASE.json and dist/main.js. */
function fakeRelease(version: string, node?: string): { file: string; sha: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "fry-rel-"));
  const top = join(dir, `fry-${version}`);
  mkdirSync(join(top, "dist"), { recursive: true });
  writeFileSync(join(top, "RELEASE.json"), JSON.stringify({ name: "fry", version, ...(node ? { node } : {}) }));
  writeFileSync(join(top, "dist", "main.js"), `#!/usr/bin/env node\nconsole.log("${version}");\n`);
  const file = join(dir, `fry-${version}.tar.gz`);
  execFileSync("tar", ["-czf", file, "-C", dir, `fry-${version}`]);
  const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
  writeFileSync(join(dir, "SHA256SUMS"), `${sha}  fry-${version}.tar.gz\n`);
  return { file, sha, dir };
}

describe("install.sh", () => {
  it("installs a release under the prefix without sudo, and refuses a bad checksum", () => {
    const rel = fakeRelease("9.9.9");
    const home = mkdtempSync(join(tmpdir(), "fry-home-"));
    const ok = spawnSync("sh", [join(REPO_ROOT, "install.sh")], { env: { ...process.env, HOME: home, SHELL: "/bin/sh", FRY_TARBALL: rel.file }, encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("Installed Fry 9.9.9");
    const bin = join(home, ".local", "bin", "fry");
    expect(execFileSync(bin, { encoding: "utf8" }).trim()).toBe("9.9.9");
    const manifest = JSON.parse(readFileSync(join(home, ".local/share/fry/app/9.9.9/.fry-install.json"), "utf8"));
    expect(manifest).toMatchObject({ version: "9.9.9", repo: "shashank-jain1/fry" });

    writeFileSync(join(rel.dir, "SHA256SUMS"), `${"0".repeat(64)}  fry-9.9.9.tar.gz\n`);
    const bad = spawnSync("sh", [join(REPO_ROOT, "install.sh")], { env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), "fry-home-")), FRY_TARBALL: rel.file }, encoding: "utf8" });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("Checksum mismatch");
  });
});

describe("install.sh on a computer with no Node.js", () => {
  const INSTALLER = join(REPO_ROOT, "install.sh");
  /** Only the tools every Mac and Linux has: no node. */
  const tools = mkdtempSync(join(tmpdir(), "fry-tools-"));
  for (const t of ["sh", "uname", "sed", "awk", "grep", "tar", "gzip", "mktemp", "cp", "mv", "rm", "ln", "mkdir", "cat", "chmod", "cut", "head", "find", "basename", "dirname", "readlink", "ldd", "sysctl", "sha256sum", "shasum", "openssl", "curl", "date"]) {
    const at = spawnSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
    if (at) symlinkSync(at, join(tools, t));
  }
  const os = process.platform === "darwin" ? "darwin" : "linux";

  /** A stand-in for nodejs.org: its Node.js runs the one these tests run on. */
  function mirror(tamper = false): string {
    const dir = mkdtempSync(join(tmpdir(), "fry-mirror-"));
    const latest = join(dir, "latest-v24.x");
    const name = `node-v24.99.0-${os}-${process.arch}`;
    mkdirSync(join(latest, name, "bin"), { recursive: true });
    mkdirSync(join(latest, name, "include"));
    writeFileSync(join(latest, name, "bin", "node"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
    execFileSync("tar", ["-czf", join(latest, `${name}.tar.gz`), "-C", latest, name]);
    const sha = createHash("sha256").update(readFileSync(join(latest, `${name}.tar.gz`))).digest("hex");
    writeFileSync(join(latest, "SHASUMS256.txt"), `${"1".repeat(64)}  node-v24.99.0-aix-ppc64.tar.gz\n${tamper ? "0".repeat(64) : sha}  ${name}.tar.gz\n`);
    return `file://${dir}`;
  }
  const install = (env: Record<string, string>, args: string[] = []) => spawnSync("sh", ["-s", "--", ...args], { input: readFileSync(INSTALLER), env: { PATH: tools, ...env }, encoding: "utf8" });

  it("brings its own, sets PATH up once, runs whatever Node.js a project uses, and uninstalls", () => {
    const rel = fakeRelease("9.9.9");
    const home = join(mkdtempSync(join(tmpdir(), "fry-home-")), "it's home");
    mkdirSync(home);
    writeFileSync(join(home, ".zshrc"), "alias ll='ls -l'\n");
    const env = { HOME: home, SHELL: "/bin/zsh", FRY_TARBALL: rel.file, FRY_NODE_MIRROR: mirror() };
    const first = install(env);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("Downloading Node.js (node-v24.99.0-");
    expect(first.stdout).toContain("Installed Fry 9.9.9");
    const node = join(home, ".local/share/fry/app/node/current");
    expect(existsSync(join(node, "bin/node"))).toBe(true);
    expect(existsSync(join(node, "include"))).toBe(false);
    const again = install(env);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain("Downloading Node.js");
    expect(readFileSync(join(home, ".zshrc"), "utf8")).toBe(`alias ll='ls -l'\n\n# Added by the Fry installer\nexport PATH="$HOME/.local/bin:$PATH"\n`);

    // An old Node.js first on the PATH, as a version manager puts it there.
    const old = mkdtempSync(join(tmpdir(), "fry-old-"));
    writeFileSync(join(old, "node"), "#!/bin/sh\necho old node\nexit 1\n", { mode: 0o755 });
    const run = spawnSync(join(home, ".local/bin/fry"), [], { env: { PATH: `${old}:${tools}` }, encoding: "utf8" });
    expect(run.stdout.trim()).toBe("9.9.9");

    writeFileSync(join(home, ".local/share/fry/fry.db"), "sessions");
    const gone = install(env, ["--uninstall"]);
    expect(gone.status, gone.stderr).toBe(0);
    expect(existsSync(join(home, ".local/bin/fry"))).toBe(false);
    expect(existsSync(join(home, ".local/share/fry/app"))).toBe(false);
    expect(readFileSync(join(home, ".local/share/fry/fry.db"), "utf8")).toBe("sessions");
    expect(readFileSync(join(home, ".zshrc"), "utf8")).toBe("alias ll='ls -l'\n\n");
  });

  it("refuses a Node.js that does not match its checksum", () => {
    const home = mkdtempSync(join(tmpdir(), "fry-home-"));
    const res = install({ HOME: home, SHELL: "/bin/bash", FRY_TARBALL: fakeRelease("9.9.9").file, FRY_NODE_MIRROR: mirror(true) });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Checksum mismatch for node-v24.99.0-");
    expect(existsSync(join(home, ".local/bin/fry"))).toBe(false);
  });

  it("does nothing when the download was cut short", () => {
    const home = mkdtempSync(join(tmpdir(), "fry-home-"));
    const script = readFileSync(INSTALLER, "utf8");
    for (const part of [0.3, 0.6, 0.9, 0.995]) {
      spawnSync("sh", ["-s"], { input: script.slice(0, Math.floor(script.length * part)), env: { PATH: tools, HOME: home, FRY_TARBALL: fakeRelease("9.9.9").file, FRY_NODE_MIRROR: mirror() }, encoding: "utf8" });
      expect(existsSync(join(home, ".local"))).toBe(false);
    }
  });

  it("keeps a command called fry that it did not install, and leaves shell settings alone when asked", () => {
    const home = mkdtempSync(join(tmpdir(), "fry-home-"));
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(join(home, ".local/bin/fry"), "#!/bin/sh\necho mine\n", { mode: 0o755 });
    const res = install({ HOME: home, SHELL: "/bin/bash", FRY_TARBALL: fakeRelease("9.9.9").file, FRY_NODE_MIRROR: mirror(), FRY_NO_MODIFY_PATH: "1" });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(home, ".local/bin/fry.old"), "utf8")).toContain("echo mine");
    expect(existsSync(join(home, ".bashrc"))).toBe(false);
    expect(res.stdout).toContain('Add it with: export PATH="$HOME/.local/bin:$PATH"');
  });
});

describe("fry update", () => {
  it("compares versions", () => {
    expect(newer("0.10.0", "0.9.9")).toBe(true);
    expect(newer("v1.0.0", "1.0.0")).toBe(false);
    expect(newer("0.1.0", "0.2.0")).toBe(false);
  });

  it("installs next to the current version, refuses a bad checksum, and rolls back", () => {
    const app = mkdtempSync(join(tmpdir(), "fry-app-"));
    const a = fakeRelease("1.0.0");
    expect(installTarball(app, readFileSync(a.file), a.sha, { prefix: "/p", repo: "o/r" })).toBe("1.0.0");
    const b = fakeRelease("1.1.0");
    expect(() => installTarball(app, readFileSync(b.file), a.sha, { prefix: "/p", repo: "o/r" })).toThrow(/Checksum mismatch/);
    expect(readlinkSync(join(app, "current"))).toBe("1.0.0");
    installTarball(app, readFileSync(b.file), b.sha, { prefix: "/p", repo: "o/r" });
    expect(readlinkSync(join(app, "current"))).toBe("1.1.0");
    expect(JSON.parse(readFileSync(join(app, "1.1.0", ".fry-install.json"), "utf8")).previous).toBe("1.0.0");
    switchTo(app, "1.0.0");
    expect(readlinkSync(join(app, "current"))).toBe("1.0.0");
    // A release that needs a newer Node.js than this one is not switched to.
    const c = fakeRelease("2.0.0", ">=99.1");
    expect(() => installTarball(app, readFileSync(c.file), c.sha, { prefix: "/p", repo: "o/r" })).toThrow(/needs Node 99\.1 or newer.*Run the install command again/);
    expect(readlinkSync(join(app, "current"))).toBe("1.0.0");
  });

  it("updates a release install from GitHub after asking", async () => {
    const app = mkdtempSync(join(tmpdir(), "fry-app-"));
    const old = fakeRelease("1.0.0");
    installTarball(app, readFileSync(old.file), old.sha, { prefix: "/p", repo: "o/r" });
    const next = fakeRelease("1.2.0");
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/releases/latest")) return new Response(JSON.stringify({ tag_name: "v1.2.0" }));
      if (url.endsWith("/SHA256SUMS")) return new Response(readFileSync(join(next.dir, "SHA256SUMS")));
      if (url.endsWith("/fry-1.2.0.tar.gz")) return new Response(readFileSync(next.file));
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const lines: string[] = [];
    const mainFile = join(app, "1.0.0", "dist", "main.js");
    expect(await updateCommand({ check: true }, { version: "1.0.0", print: (l) => void lines.push(l), confirm: async () => true, fetch: fetcher, mainFile })).toBe(0);
    expect(lines).toEqual(["Fry 1.2.0 is available (this is 1.0.0)."]);
    expect(readlinkSync(join(app, "current"))).toBe("1.0.0");
    let asked = "";
    await updateCommand({}, { version: "1.0.0", print: (l) => void lines.push(l), confirm: async (q) => ((asked = q), true), fetch: fetcher, mainFile });
    expect(asked).toBe("Download and install 1.2.0 from github.com/o/r?");
    expect(readlinkSync(join(app, "current"))).toBe("1.2.0");
    expect(urls).toContain("https://github.com/o/r/releases/download/v1.2.0/fry-1.2.0.tar.gz");
    // Rolling back from the new version's own files.
    await updateCommand({ rollback: true }, { version: "1.2.0", print: (l) => void lines.push(l), confirm: async () => true, mainFile: join(app, "1.2.0", "dist", "main.js") });
    expect(readlinkSync(join(app, "current"))).toBe("1.0.0");
  });

  it("checks for a newer release at most once a day, only for release installs", async () => {
    const app = mkdtempSync(join(tmpdir(), "fry-app-"));
    const old = fakeRelease("1.0.0");
    installTarball(app, readFileSync(old.file), old.sha, { prefix: "/p", repo: "o/r" });
    let calls = 0;
    const fetcher = (async () => (calls++, new Response(JSON.stringify({ tag_name: "v1.3.0" })))) as unknown as typeof fetch;
    const mainFile = join(app, "1.0.0", "dist", "main.js");
    const first = await updateNotice("1.0.0", { fetch: fetcher, mainFile });
    expect(first.notice).toContain("Fry 1.3.0 is available");
    expect(await updateNotice("1.0.0", { fetch: fetcher, mainFile, lastCheck: new Date(Date.now() - 3600_000).toISOString() })).toEqual({ checked: false });
    expect(calls).toBe(1);
    expect(await updateNotice("0.1.0", { fetch: fetcher, mainFile: join(REPO_ROOT, "packages/cli/dist/main.js") })).toEqual({ checked: false });
    const failing = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await updateNotice("1.0.0", { fetch: failing, mainFile })).toEqual({ checked: true });
  });

  it("only shows the commands for a git checkout when declined", async () => {
    const ran: string[] = [];
    const lines: string[] = [];
    await updateCommand({}, { version: "0.1.0", print: (l) => void lines.push(l), confirm: async () => false, run: (f, a) => void ran.push(`${f} ${a.join(" ")}`), mainFile: join(REPO_ROOT, "packages/cli/dist/main.js") });
    expect(lines.join("\n")).toContain("pull --ff-only");
    expect(ran).toEqual([]);
  });
});

describe("fry doctor", () => {
  const ctx = (over: Partial<DoctorContext> = {}): DoctorContext => {
    const base = mkdtempSync(join(tmpdir(), "fry-doc-"));
    return {
      configDir: join(base, "config"),
      dataDir: join(base, "data"),
      cwd: base,
      version: "0.1.0",
      env: { TERM: "xterm-256color", ANTHROPIC_API_KEY: "x" },
      keyProviders: () => ["telegram"],
      agents: () => [{ id: "claude", name: "Claude Code", status: "ready" }],
      model: () => ({ ok: true, ref: "anthropic/x", detail: "anthropic/x" }),
      gateway: () => ({ token: false, approved: 0, jobs: 0 }),
      run: async (file) => ({ code: file === "git" ? 0 : 1, out: "git version 2.0" }),
      isTTY: true,
      ...over,
    };
  };

  it("reports a healthy setup, never printing key values", async () => {
    const checks = await runDoctor(ctx());
    const by = Object.fromEntries(checks.map((c) => [c.area, c]));
    expect(by.Node!.status).toBe("ok");
    expect(by.Keys).toMatchObject({ status: "ok", detail: "environment: ANTHROPIC_API_KEY" });
    expect(by.Search!.status).toBe("ok");
    expect(JSON.stringify(checks)).not.toContain('"x"');
  });

  it("flags a broken config and a missing model with fixes", async () => {
    const c = ctx({ model: () => ({ ok: false, detail: "the offline demo model" }), env: {}, agents: () => [] });
    mkdirSync(c.configDir, { recursive: true });
    writeFileSync(join(c.configDir, "config.json"), '{ "model": "x", }');
    const checks = await runDoctor(c);
    const by = Object.fromEntries(checks.map((x) => [x.area, x]));
    expect(by.Config).toMatchObject({ status: "fail" });
    expect(by.Keys).toMatchObject({ status: "warn" });
    expect(by.Keys!.fix).toContain("fry auth set");
    expect(formatChecks(checks)).toMatch(/1 problem to fix/);
  });

  it("warns about unknown config keys", async () => {
    const c = ctx();
    mkdirSync(c.configDir, { recursive: true });
    writeFileSync(join(c.configDir, "config.json"), '{ "modle": "x" }');
    const by = Object.fromEntries((await runDoctor(c)).map((x) => [x.area, x]));
    expect(by.Config).toMatchObject({ status: "warn" });
    expect(by.Config!.detail).toContain("unknown key modle");
    expect(existsSync(c.dataDir)).toBe(true);
  });
});
