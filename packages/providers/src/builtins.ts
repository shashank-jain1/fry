import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Provider } from "@earendil-works/pi-ai";

type AllModule = typeof import("@earendil-works/pi-ai/providers/all");

/** Registered at start-up; everything else in pi-ai's catalog loads on first need. */
export const EAGER_PROVIDERS = ["anthropic", "google", "openai", "openrouter"] as const;

/**
 * Left out of the catalog: `openai-codex` signs in with a ChatGPT plan only (moved to 4b, and
 * Fry does not reuse another product's OAuth client), and `typesafe` has no chat models.
 */
const EXCLUDED = new Set(["openai-codex", "typesafe"]);

let loaded: AllModule | undefined;

/**
 * pi-ai's full provider list, loaded synchronously the first time it is needed. Loading it
 * costs about 40 ms (the catalog data of some 40 providers), so start-up skips it unless a
 * model outside the four eager providers is asked for. `require` of an ES module is stable
 * in Node 22.12+; the path is resolved first because the package exports only "import".
 */
function allModule(): AllModule {
  loaded ??= createRequire(import.meta.url)(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/providers/all"))) as AllModule;
  return loaded;
}

/** Fresh instances of every chat provider pi-ai ships, minus the excluded ones. */
export function loadBuiltinProviders(): Provider[] {
  return allModule()
    .builtinProviders()
    .filter((p) => !EXCLUDED.has(p.id));
}

/** Ids of every provider pi-ai ships, including excluded ones (so a catalog refresh does not re-add them). */
export function builtinProviderIds(): ReadonlySet<string> {
  const all = allModule();
  return new Set([...all.getBuiltinProviders(), ...all.builtinProviders().map((p) => p.id), "google-ai-ultra"]);
}
