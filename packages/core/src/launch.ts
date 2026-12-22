import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { findOnPath } from "./agents/discovery.js";

export interface Launch {
  file: string;
  args: string[];
  /** For spawn: the arguments are quoted already. */
  windowsVerbatimArguments?: true;
}

/**
 * What to spawn for a command the user could type. On Windows npm installs commands as `.cmd`
 * files, which Node does not start by name: the program inside is started directly, and any other
 * batch file goes through cmd.exe. Elsewhere, and when nothing is found, it comes back unchanged.
 */
export function launchable(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Launch {
  if (platform !== "win32") return { file: command, args: [...args] };
  const found = findOnPath(command, env, platform);
  if (!found) return { file: command, args: [...args] };
  if (!/\.(cmd|bat)$/i.test(found)) return { file: found, args: [...args] };
  const inner = shimTarget(found);
  if (inner) {
    if (/\.exe$/i.test(inner)) return { file: inner, args: [...args] };
    const beside = join(dirname(found), "node.exe");
    return { file: existsSync(beside) ? beside : (findOnPath("node", env, platform) ?? process.execPath), args: [inner, ...args] };
  }
  // cmd.exe reads the line, and the file may use an argument without its quotes: then these run
  // or change something. No quoting is right for every file, so they are refused.
  const unsafe = args.find((a) => /["%!&|<>^\r\n]/.test(a)) ?? (/["%!\r\n]/.test(found) ? found : undefined);
  if (unsafe !== undefined) throw new Error(`Fry cannot pass ${JSON.stringify(unsafe)} to ${found} safely.`);
  const line = [found, ...args].map((a) => `"${a}"`).join(" ");
  return { file: env.ComSpec ?? env.COMSPEC ?? join(env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

/** The script or program an npm `.cmd` file starts: its last line ends in `"%dp0%\…\cli.js" %*`. */
function shimTarget(file: string): string | undefined {
  try {
    const m = /"%(?:~dp0|dp0%)\\?([^"%]+)"\s+%\*/i.exec(readFileSync(file, "utf8"));
    if (!m) return undefined;
    const target = resolve(dirname(file), m[1]!.replaceAll("\\", "/"));
    return /^\.(js|mjs|cjs|exe)$/i.test(extname(target)) && existsSync(target) ? target : undefined;
  } catch {
    return undefined;
  }
}
