import { spawn } from "node:child_process";

/** Clipboard commands to try, in order, for this platform. Each reads the text on stdin. */
function candidates(): [string, string[]][] {
  if (process.platform === "darwin") return [["pbcopy", []]];
  if (process.platform === "win32") return [["clip", []]];
  const list: [string, string[]][] = [];
  if (process.env.WAYLAND_DISPLAY) list.push(["wl-copy", []]);
  if (process.env.DISPLAY) list.push(["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]);
  if (process.env.WSL_DISTRO_NAME) list.push(["clip.exe", []]);
  return list;
}

function runCopy(cmd: string, args: string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    try {
      // wl-copy and xclip keep running to own the selection, so don't wait on them beyond writing.
      const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"], detached: true });
      child.on("error", () => finish(false));
      child.on("exit", (code) => finish(code === 0));
      child.stdin.end(text, () => setTimeout(() => finish(true), 150));
      child.unref();
    } catch {
      finish(false);
    }
  });
}

/**
 * Copy text to the system clipboard for full-screen selection. Uses the platform's clipboard
 * command, since many terminals (GNOME Terminal and other VTE ones among them) ignore OSC 52;
 * falls back to an OSC 52 write when no command is available.
 */
export async function copyToClipboard(text: string, write: (data: string) => void): Promise<boolean | string> {
  for (const [cmd, args] of candidates()) {
    if (await runCopy(cmd, args, text)) return true;
  }
  write(`\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`);
  return true;
}
