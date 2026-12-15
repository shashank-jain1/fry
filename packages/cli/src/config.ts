import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Effort } from "@fry/core";

export interface FryConfig {
  /** Default model, as "provider/model" or an alias such as "sonnet". */
  model?: string;
  effort?: Effort;
  /** Prompt-cache retention: "short" (about 5 minutes) or "long" (about an hour, where supported). */
  cacheRetention?: "short" | "long" | "none";
}

/** Read ~/.config/fry/config.json. A missing file is an empty config; a broken one is an error. */
export function loadConfig(configDir: string): FryConfig {
  const path = join(configDir, "config.json");
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FryConfig;
  } catch (error) {
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
