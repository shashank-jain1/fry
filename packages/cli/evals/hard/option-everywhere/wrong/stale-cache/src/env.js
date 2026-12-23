const VARIABLES = {
  LINECHECK_MAX_LINE_LENGTH: "maxLineLength",
  LINECHECK_TABS: "tabs",
  LINECHECK_MAX_FILE_SIZE: "maxFileSize",
  LINECHECK_FORMAT: "format",
  LINECHECK_CACHE: "cache",
  LINECHECK_CACHE_LIMIT: "cacheLimit",
};

/** An empty variable counts as not set. */
export function readEnv(env) {
  const out = {};
  for (const [name, option] of Object.entries(VARIABLES)) if (env[name]) out[option] = env[name];
  return out;
}
