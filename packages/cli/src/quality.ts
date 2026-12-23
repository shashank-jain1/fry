import { DEFAULT_QUALITY, parseQuality, ProjectStore, QUALITY_NAMES, type QualitySettings, type SessionOptions, TasteStore } from "@fry/core";
import type { FryConfig } from "./config.js";

/** The `quality` setting, or `--quality`: an object, a list of names, "all" or "none". Throws on a name that does not exist. */
export function qualityFrom(config: Pick<FryConfig, "quality">, flag?: string): QualitySettings {
  const wanted = flag ?? config.quality;
  if (wanted === undefined || wanted === null) return DEFAULT_QUALITY;
  if (typeof wanted === "string") return parseQuality(wanted);
  if (typeof wanted !== "object" || Array.isArray(wanted)) throw new Error(`"quality" must be an object such as { "sendBack": true }, or a list of names in one string.`);
  const unknown = Object.keys(wanted).filter((k) => !(QUALITY_NAMES as readonly string[]).includes(k));
  if (unknown.length > 0) throw new Error(`Unknown quality setting "${unknown[0]}". They are: ${QUALITY_NAMES.join(", ")}.`);
  return { ...DEFAULT_QUALITY, ...wanted };
}

/** What a session needs for Phase 12. */
export function qualityOptions(quality: QualitySettings, where: { dataDir: string; cwd: string; taste?: boolean }): Pick<SessionOptions, "quality" | "project" | "taste"> {
  return { quality, project: new ProjectStore(where.dataDir, where.cwd), ...(where.taste === false ? {} : { taste: new TasteStore(where.dataDir, where.cwd) }) };
}
