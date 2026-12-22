import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { installMethod } from "./doctor.js";

/**
 * `fry update` (Phase 6 §6.3). A git checkout is pulled and rebuilt; a release install
 * downloads the new tarball, checks it against SHA256SUMS and switches the `current` link,
 * keeping the old version for `fry update rollback`; an npm install is updated with npm. Nothing
 * runs without the user's OK, and nothing checks for updates unless asked.
 */

export interface InstallManifest {
  version: string;
  prefix: string;
  repo: string;
  previous?: string;
  installedAt?: string;
}

export interface UpdateContext {
  version: string;
  print: (line: string) => void;
  confirm: (question: string) => Promise<boolean>;
  fetch?: typeof fetch;
  /** Overrides for tests. */
  mainFile?: string;
  run?: (file: string, args: string[], cwd?: string) => void;
}

/** True when `a` is a newer version than `b` (plain x.y.z). */
export function newer(a: string, b: string): boolean {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

export async function latestRelease(repo: string, fetcher: typeof fetch = fetch): Promise<string> {
  const res = await fetcher(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { accept: "application/vnd.github+json", "user-agent": "fry-update" } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for the latest release of ${repo}.`);
  const body = (await res.json()) as { tag_name?: string };
  if (!body.tag_name) throw new Error("The latest release has no tag.");
  return body.tag_name.replace(/^v/, "");
}

async function download(url: string, fetcher: typeof fetch): Promise<Buffer> {
  const res = await fetcher(url, { headers: { "user-agent": "fry-update" } });
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Install a release tarball next to the current version and switch to it. `appDir` holds
 * `<version>/` folders and the `current` link; the command link points through `current`.
 */
export function installTarball(appDir: string, tarball: Buffer, expectedSha: string, meta: { prefix: string; repo: string }): string {
  const got = createHash("sha256").update(tarball).digest("hex");
  if (got !== expectedSha) throw new Error(`Checksum mismatch: expected ${expectedSha}, got ${got}. Nothing was changed.`);
  const work = mkdtempSync(join(tmpdir(), "fry-update-"));
  try {
    writeFileSync(join(work, "fry.tar.gz"), tarball);
    mkdirSync(join(work, "x"));
    execFileSync(process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar", ["-xzf", join(work, "fry.tar.gz"), "-C", join(work, "x")]);
    const top = readdirSync(join(work, "x")).find((n) => n.startsWith("fry-"));
    if (!top || !existsSync(join(work, "x", top, "RELEASE.json"))) throw new Error("The download does not look like a Fry release.");
    const { version, node } = JSON.parse(readFileSync(join(work, "x", top, "RELEASE.json"), "utf8")) as { version: string; node?: string };
    const needs = /\d+(\.\d+)*/.exec(node ?? "")?.[0];
    if (needs && newer(needs, process.versions.node)) {
      throw new Error(`Fry ${version} needs Node ${needs} or newer, and this is ${process.versions.node}. Run the install command again, which brings a newer one: ${installCommand(meta.repo)}`);
    }
    const current = join(appDir, "current");
    const previous = existsSync(current) ? basename(readlinkSync(current)) : undefined;
    const manifest: InstallManifest = { version, prefix: meta.prefix, repo: meta.repo, ...(previous && previous !== version ? { previous } : {}), installedAt: new Date().toISOString() };
    writeFileSync(join(work, "x", top, ".fry-install.json"), `${JSON.stringify(manifest)}\n`);
    rmSync(join(appDir, version), { recursive: true, force: true });
    renameSync(join(work, "x", top), join(appDir, version));
    switchTo(appDir, version);
    return version;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const installCommand = (repo: string) =>
  process.platform === "win32" ? `irm https://raw.githubusercontent.com/${repo}/main/install.ps1 | iex` : `curl -fsSL https://raw.githubusercontent.com/${repo}/main/install.sh | sh`;

/** Point `current` at a version folder, atomically. */
export function switchTo(appDir: string, version: string): void {
  if (!existsSync(join(appDir, version, "dist", "main.js"))) throw new Error(`${join(appDir, version)} is not an installed Fry version.`);
  if (process.platform === "win32") {
    // A junction needs no administrator, and Windows does not rename one over another.
    const link = join(appDir, "current");
    if (existsSync(link)) rmdirSync(link);
    symlinkSync(join(appDir, version), link, "junction");
    return;
  }
  const tmp = join(appDir, `.current-${process.pid}`);
  rmSync(tmp, { force: true });
  symlinkSync(version, tmp);
  renameSync(tmp, join(appDir, "current"));
}

/**
 * The opt-in daily check (`"updates": { "check": true }`): for a release install, at most once a
 * day, a one-line note when a newer release exists. Never downloads; never throws.
 */
export async function updateNotice(version: string, opts: { lastCheck?: string; now?: Date; fetch?: typeof fetch; mainFile?: string }): Promise<{ checked: boolean; notice?: string }> {
  const now = opts.now ?? new Date();
  if (opts.lastCheck && now.getTime() - Date.parse(opts.lastCheck) < 24 * 3600 * 1000) return { checked: false };
  try {
    const install = installMethod(opts.mainFile);
    if (install.kind !== "tarball") return { checked: false };
    const manifest = JSON.parse(readFileSync(join(install.root, ".fry-install.json"), "utf8")) as InstallManifest;
    const latest = await latestRelease(manifest.repo, opts.fetch ?? ((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) })));
    return { checked: true, ...(newer(latest, version) ? { notice: `Fry ${latest} is available (this is ${version}). Run \`fry update\` to install it.` } : {}) };
  } catch {
    return { checked: true };
  }
}

export async function updateCommand(flags: { check?: boolean; rollback?: boolean }, ctx: UpdateContext): Promise<number> {
  const fetcher = ctx.fetch ?? fetch;
  const run = ctx.run ?? ((file: string, args: string[], cwd?: string) => void execFileSync(file, args, { cwd, stdio: "inherit" }));
  const install = installMethod(ctx.mainFile);
  if (install.kind === "git") {
    const steps: [string, string[]][] = [
      ["git", ["-C", install.root, "pull", "--ff-only"]],
      ["pnpm", ["-C", install.root, "install", "--frozen-lockfile"]],
      ["pnpm", ["-C", install.root, "build"]],
    ];
    ctx.print(`Fry ${ctx.version} runs from a git checkout at ${install.root}. Updating it means:`);
    for (const [f, a] of steps) ctx.print(`  ${f} ${a.join(" ")}`);
    if (flags.check || flags.rollback) return flags.rollback ? (ctx.print("Roll back with git in the checkout (e.g. git checkout <commit> && pnpm build)."), 1) : 0;
    if (!(await ctx.confirm("Run these now?"))) return 0;
    for (const [f, a] of steps) run(f, a);
    ctx.print("Updated. Restart Fry to use the new version.");
    return 0;
  }
  if (install.kind === "npm") {
    ctx.print(`Fry ${ctx.version} was installed with npm. Updating it means:\n  npm install -g fry-agent@latest`);
    if (flags.check || flags.rollback) return 0;
    if (!(await ctx.confirm("Run it now?"))) return 0;
    run("npm", ["install", "-g", "fry-agent@latest"]);
    return 0;
  }
  if (install.kind !== "tarball") {
    ctx.print(`Fry ${ctx.version} runs from ${install.root}, which is not a git checkout, a release install or an npm install, so \`fry update\` cannot update it. Reinstall with install.sh.`);
    return 1;
  }
  const manifest = JSON.parse(readFileSync(join(install.root, ".fry-install.json"), "utf8")) as InstallManifest;
  const appDir = dirname(install.root);
  if (flags.rollback) {
    if (!manifest.previous || !existsSync(join(appDir, manifest.previous))) {
      ctx.print("There is no earlier version to go back to.");
      return 1;
    }
    switchTo(appDir, manifest.previous);
    ctx.print(`Switched back to Fry ${manifest.previous}. ${manifest.version} is still in ${join(appDir, manifest.version)}.`);
    return 0;
  }
  const latest = await latestRelease(manifest.repo, fetcher);
  if (!newer(latest, ctx.version)) {
    ctx.print(`Fry ${ctx.version} is the latest release.`);
    return 0;
  }
  ctx.print(`Fry ${latest} is available (this is ${ctx.version}).`);
  if (flags.check) return 0;
  if (!(await ctx.confirm(`Download and install ${latest} from github.com/${manifest.repo}?`))) return 0;
  const base = `https://github.com/${manifest.repo}/releases/download/v${latest}`;
  const file = `${process.platform === "win32" ? "fry-windows" : "fry"}-${latest}.tar.gz`;
  const sums = (await download(`${base}/SHA256SUMS`, fetcher)).toString("utf8");
  const expected = sums.split("\n").find((l) => l.trim().endsWith(` ${file}`))?.split(/\s+/)[0];
  if (!expected) throw new Error(`${file} is not listed in SHA256SUMS.`);
  const version = installTarball(appDir, await download(`${base}/${file}`, fetcher), expected, { prefix: manifest.prefix, repo: manifest.repo });
  ctx.print(`Installed Fry ${version}. \`fry update --rollback\` goes back to ${ctx.version}.`);
  return 0;
}
