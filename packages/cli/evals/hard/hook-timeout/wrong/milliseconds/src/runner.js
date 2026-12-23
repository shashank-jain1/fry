import { exec as realExec } from "./exec.js";

/** `run(event)` runs the hooks for an event, one after the other. Gives false if one of them stopped it. */
export function createRunner({ folder, hooks }, { exec = realExec, log = console.log } = {}) {
  async function runHook(hook) {
    for (let tries = 0; tries <= hook.retries; tries++) {
      const { code, timedOut } = await exec(hook.run, { cwd: folder, timeoutMs: hook.timeoutMs });
      if (code === 0) {
        log(`ok      ${hook.run}`);
        return true;
      }
      log(`failed  ${hook.run} (${timedOut ? `timed out after ${hook.timeoutMs / 1000} s` : `exit code ${code}`})`);
    }
    return false;
  }
  return {
    async run(event) {
      for (const hook of hooks.filter((h) => h.on === event)) if (!(await runHook(hook)) && hook.onFailure === "stop") return false;
      return true;
    },
  };
}
