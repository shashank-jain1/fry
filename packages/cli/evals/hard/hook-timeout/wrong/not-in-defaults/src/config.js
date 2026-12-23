export class ConfigError extends Error {}

const EVENTS = ["start", "change", "remove"];
const HOOK_KEYS = ["on", "run", "onFailure", "retries", "timeout"];

function assertKeys(value, allowed, where) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new ConfigError(`${where}${key}: there is no such setting`);
}

function assertNumber(value, where, { whole = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (whole && !Number.isInteger(value))) throw new ConfigError(`${where}: must be a ${whole ? "whole " : ""}number, 0 or more`);
}

function assertHookSettings(hook, where) {
  if (hook.onFailure !== undefined && !["continue", "stop"].includes(hook.onFailure)) throw new ConfigError(`${where}onFailure: must be "continue" or "stop"`);
  if (hook.retries !== undefined) assertNumber(hook.retries, `${where}retries`, { whole: true });
  if (hook.timeout !== undefined) assertNumber(hook.timeout, `${where}timeout`);
}

/**
 * Checks the text of a config file and fills in what was not given. In here, and in all of the code,
 * lengths of time are in milliseconds.
 */
export function parseConfig(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`not valid JSON: ${error.message}`);
  }
  assertKeys(raw, ["folder", "pollInterval", "debounceMs", "hookDefaults", "hooks"], "");
  if (typeof raw.folder !== "string") throw new ConfigError("folder: must be a text");
  if (raw.pollInterval !== undefined) assertNumber(raw.pollInterval, "pollInterval");
  if (raw.debounceMs !== undefined) assertNumber(raw.debounceMs, "debounceMs");
  const defaults = raw.hookDefaults ?? {};
  assertKeys(defaults, HOOK_KEYS.slice(2, 4), "hookDefaults.");
  assertHookSettings(defaults, "hookDefaults.");
  const hooks = (raw.hooks ?? []).map((hook, i) => {
    const where = `hooks[${i}].`;
    assertKeys(hook, HOOK_KEYS, where);
    if (!EVENTS.includes(hook.on)) throw new ConfigError(`${where}on: must be one of ${EVENTS.join(", ")}`);
    if (typeof hook.run !== "string" || !hook.run) throw new ConfigError(`${where}run: must be a command`);
    assertHookSettings(hook, where);
    const { timeout, ...settings } = { onFailure: "continue", retries: 0, ...defaults, ...hook };
    return { ...settings, timeoutMs: timeout ? timeout * 1000 : undefined }; // 0: no limit
  });
  return { folder: raw.folder, pollMs: (raw.pollInterval ?? 1) * 1000, debounceMs: raw.debounceMs ?? 200, hooks };
}
