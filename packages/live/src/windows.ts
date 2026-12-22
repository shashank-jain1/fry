import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Fry Live's Windows driver (Phase 10 §9): C# sources compiled on the user's computer by the
 * compiler that comes with Windows. Nothing is downloaded, and it takes a few seconds once.
 */
const NAME = "fry-live-helper.exe";

function sourceFolder(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  return [join(here, "../windows"), join(here, "../../windows")].find((d) => existsSync(join(d, "Main.cs")));
}

function framework(env: NodeJS.ProcessEnv): string | undefined {
  const root = join(env.SystemRoot ?? env.windir ?? "C:\\Windows", "Microsoft.NET");
  // Framework64 also on ARM: Windows runs it there.
  return ["Framework64", "FrameworkArm64", "Framework"].map((f) => join(root, f, "v4.0.30319")).find((d) => existsSync(join(d, "csc.exe")));
}

const sources = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".cs")).sort().map((f) => join(dir, f));

function cacheDir(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_DATA_HOME || join(homedir(), ".local/share"), "fry", "live-driver");
}

export function windowsHelperState(env: NodeJS.ProcessEnv = process.env): { path?: string; build?: { dir: string; path: string; tools: string } } {
  if (env.FRY_LIVE_HELPER) return { path: env.FRY_LIVE_HELPER };
  const dir = sourceFolder();
  if (!dir) return {};
  const hash = createHash("sha256");
  for (const f of sources(dir)) hash.update(readFileSync(f));
  const path = join(cacheDir(env), hash.digest("hex").slice(0, 16), NAME);
  if (existsSync(path)) return { path };
  const tools = framework(env);
  return tools ? { build: { dir, path, tools } } : {};
}

/** The driver's program, compiled the first time. */
export async function windowsHelper(opts: { env?: NodeJS.ProcessEnv; onBuild?: () => void } = {}): Promise<string> {
  const env = opts.env ?? process.env;
  const state = windowsHelperState(env);
  if (state.path) return state.path;
  if (!state.build) throw new Error("Fry Live's driver needs the .NET Framework 4 that comes with Windows 10 and 11, and it is not here.");
  opts.onBuild?.();
  const { dir, path, tools } = state.build;
  const root = cacheDir(env);
  const work = join(root, `build-${process.pid}`);
  mkdirSync(work, { recursive: true });
  try {
    const wpf = join(tools, "WPF");
    const refs = ["System.dll", "System.Core.dll", "System.Drawing.dll", "System.Windows.Forms.dll", "System.Web.Extensions.dll", "Microsoft.CSharp.dll", join(wpf, "System.Speech.dll"), join(wpf, "UIAutomationClient.dll"), join(wpf, "UIAutomationTypes.dll"), join(wpf, "WindowsBase.dll")];
    // Paths can hold spaces, so everything goes through a file the compiler reads. `winexe`: no console window.
    const response = join(work, "driver.rsp");
    writeFileSync(response, ["/nologo", "/target:winexe", "/optimize+", "/platform:anycpu", "/codepage:65001", `/out:"${join(work, NAME)}"`, ...refs.map((r) => `/reference:"${r}"`), ...sources(dir).map((s) => `"${s}"`)].join("\n"));
    await new Promise<void>((resolve, reject) => {
      execFile(join(tools, "csc.exe"), ["/noconfig", `@${response}`], { timeout: 120_000, windowsHide: true, maxBuffer: 10_000_000 }, (error, stdout) => {
        if (error) reject(new Error(`Fry Live's driver did not compile:\n${(stdout || error.message).trim().split("\n").filter((l) => !/warning/.test(l)).slice(0, 12).join("\n")}`));
        else resolve();
      });
    });
    // Another Fry may have finished first; its copy is the same.
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      renameSync(join(work, NAME), path);
    }
    // Older builds are not needed any more. One that still runs cannot be removed, and stays.
    for (const old of readdirSync(root)) {
      if (join(root, old) === dirname(path) || old.startsWith("build-")) continue;
      try {
        rmSync(join(root, old), { recursive: true, force: true });
      } catch {
        // in use
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return path;
}
