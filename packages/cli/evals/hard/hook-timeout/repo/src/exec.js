import { spawn } from "node:child_process";

/**
 * Runs a command in a shell. Gives { code, timedOut }: `code` is null when the command was ended from outside.
 * `timeoutMs`: end it after that long; 0 ends it at once, undefined never.
 */
export function exec(command, { cwd, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, cwd, stdio: "inherit" });
    let timedOut = false;
    const end = () => {
      timedOut = true;
      child.kill("SIGKILL");
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(end, timeoutMs);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut });
    });
  });
}
