import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { MacPermissions } from "./helper.js";

const run = promisify(execFile);
const NAME = "fry-live-helper";

/** The driver's folder: its sources in a checkout, and the built program in a release. */
function macFolder(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  return [join(here, "../macos"), join(here, "../../macos")].find((d) => existsSync(join(d, "build.sh")) || existsSync(join(d, "bin", NAME)));
}

function sourceHash(dir: string): string {
  const hash = createHash("sha256");
  const files = [join(dir, "build.sh"), join(dir, "Info.plist"), ...readdirSync(join(dir, "Sources")).sort().map((f) => join(dir, "Sources", f))];
  for (const f of files) hash.update(readFileSync(f));
  return hash.digest("hex").slice(0, 16);
}

function cacheDir(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_DATA_HOME || join(homedir(), ".local/share"), "fry", "live-driver");
}

/** Where the driver is or would be, and whether it still has to be compiled. */
export function macHelperState(env: NodeJS.ProcessEnv = process.env): { path?: string; build?: { dir: string; path: string } } {
  if (env.FRY_LIVE_HELPER) return { path: env.FRY_LIVE_HELPER };
  const dir = macFolder();
  if (!dir) return {};
  const packed = join(dir, "bin", NAME);
  if (existsSync(packed)) return { path: packed };
  const path = join(cacheDir(env), sourceHash(dir), NAME);
  return existsSync(path) ? { path } : { build: { dir, path } };
}

/** The macOS driver (Phase 9 §2): from the release, or compiled once from a git checkout. */
export async function macHelper(opts: { env?: NodeJS.ProcessEnv; onBuild?: () => void } = {}): Promise<string> {
  const env = opts.env ?? process.env;
  const state = macHelperState(env);
  if (state.path) return state.path;
  if (!state.build) throw new Error("Fry Live's macOS driver is missing from this install.");
  if (!(await hasSwift())) throw new Error("Fry Live's driver has to be compiled in a git checkout, which needs Apple's command line tools: run `xcode-select --install`, then try again.");
  opts.onBuild?.();
  const { dir, path } = state.build;
  const root = cacheDir(env);
  mkdirSync(root, { recursive: true });
  const fresh = join(root, `${NAME}.${process.pid}`);
  try {
    await run("sh", [join(dir, "build.sh"), fresh], { env, timeout: 300_000, maxBuffer: 10_000_000 });
  } catch (error) {
    const e = error as { stderr?: string; message: string };
    throw new Error(`Fry Live's driver did not compile:\n${(e.stderr || e.message).trim().split("\n").slice(-8).join("\n")}`);
  }
  // Older builds are not needed any more.
  for (const old of readdirSync(root)) if (old !== `${NAME}.${process.pid}`) rmSync(join(root, old), { recursive: true, force: true });
  mkdirSync(dirname(path), { recursive: true });
  renameSync(fresh, path);
  return path;
}

async function hasSwift(): Promise<boolean> {
  try {
    // Without the tools, plain `swiftc` opens Apple's install dialog; asking xcode-select does not.
    await run("xcode-select", ["-p"], { timeout: 5000 });
    await run("xcrun", ["--find", "swiftc"], { timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

/** What to tell the user when macOS has not given Fry a permission yet. */
export function permissionHelp(p: MacPermissions): string | undefined {
  if (p.accessibility) return undefined;
  const host = p.host ?? "the terminal Fry runs in";
  return `macOS has to allow this first. In System Settings › Privacy & Security › Accessibility, turn on ${host}, then start live control again. (macOS gives the permission to ${host}, so everything run in it gets it.)`;
}
