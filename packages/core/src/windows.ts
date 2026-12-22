import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

/**
 * Fry on Windows itself (Phase 10 §9). Commands run in Git for Windows' bash, so the shell tool,
 * its read-only list and its safety floors are the same on every system; what differs is how
 * folders are written, how a tree of processes is stopped, and where bash is.
 */
export const onWindows = process.platform === "win32";

/** `C:\Users\me` as Git's bash writes it: `/c/Users/me`. Other paths come back unchanged. */
export function bashPath(path: string): string {
  const p = path.replaceAll("\\", "/");
  // Unquoted, bash eats a backslash: `C:\Users` reaches a program as `C:Users`.
  return p.replace(/^(?:\/\/[?.]\/)?([a-z]):\/*/i, (_, drive: string) => `/${drive.toLowerCase()}/`).replace(/^(\/[a-z])\/$/, "$1");
}

/** `/c/Users/me` as Windows writes it. Other paths come back unchanged. */
export function nativePath(path: string): string {
  const m = /^\/(?:(?:proc\/)?cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path);
  return m ? `${m[1]!.toUpperCase()}:\\${(m[2] ?? "").replaceAll("/", "\\")}` : path;
}

/** Git for Windows' bash. Not the bash in System32, which starts Linux (WSL). */
export function gitBash(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.FRY_BASH) return env.FRY_BASH;
  const roots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]].filter(Boolean).map((d) => join(d!, "Git"));
  if (env.LOCALAPPDATA) roots.push(join(env.LOCALAPPDATA, "Programs", "Git"), join(env.LOCALAPPDATA, "fry", "git"));
  // Installed elsewhere: beside the git on the PATH (…\Git\cmd\git.exe).
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) if (dir && existsSync(join(dir, "git.exe"))) roots.push(dirname(dir));
  for (const root of roots) {
    const bash = join(root, "bin", "bash.exe");
    if (existsSync(bash)) return bash;
  }
  return undefined;
}

export const NO_BASH = "There is no shell here: Fry runs commands in the bash that comes with Git for Windows. Ask the user to install it (`winget install Git.Git`) and start Fry again. Reading, writing and searching files work without it.";

/** How a command's process is started, so that all of it can be stopped later and no window opens. */
export const ownGroup = onWindows ? { windowsHide: true } : { detached: true };

/** Stop a process and everything it started. */
export function killTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  if (onWindows) {
    execFile("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}
