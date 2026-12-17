import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { formatChecks, runDoctor, type DoctorContext } from "../src/doctor.js";
import { installTarball, newer, switchTo, updateCommand, updateNotice } from "../src/update.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

/** A tiny stand-in release tarball: fry-<v>/RELEASE.json and dist/main.js. */
function fakeRelease(version: string): { file: string; sha: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "fry-rel-"));
  const top = join(dir, `fry-${version}`);
  mkdirSync(join(top, "dist"), { recursive: true });
  writeFileSync(join(top, "RELEASE.json"), JSON.stringify({ name: "fry", version }));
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
    const ok = spawnSync("sh", [join(REPO_ROOT, "install.sh")], { env: { ...process.env, HOME: home, FRY_TARBALL: rel.file }, encoding: "utf8" });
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
