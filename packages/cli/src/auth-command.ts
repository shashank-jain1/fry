import type { PiProvider } from "@fry/providers";
import { type AuthStore, KEY_PROVIDERS, lastFour, readSecret } from "./auth.js";

export interface AuthCommandContext {
  auth: AuthStore;
  /** The catalog, to check provider ids and find environment keys. */
  pi: Pick<PiProvider, "hasProvider" | "credentials" | "providerIds">;
  print: (line: string) => void;
  fail: (message: string) => void;
  /** Reads the key without echoing it; tests pass their own. */
  readSecret?: (prompt: string) => Promise<string>;
  env?: NodeJS.ProcessEnv;
}

const USAGE = "Usage: fry auth set <provider> | fry auth add <provider> [--label name] | fry auth list | fry auth remove <provider> [--label name]";

/**
 * `fry auth …`. `set` saves a provider's default key; `add` adds another key to its pool,
 * used in turn when one is rate-limited or refused; `list` shows labels and last four
 * characters only; `remove` drops one labelled key or all of a provider's keys.
 * `--label` may be passed in `opts` (when main.ts parsed it) or left in `args`.
 */
export async function authCommand(args: string[], ctx: AuthCommandContext, opts: { label?: string } = {}): Promise<number> {
  const rest = [...args];
  let label = opts.label;
  const at = rest.findIndex((a) => a === "--label" || a.startsWith("--label="));
  if (at >= 0) {
    const arg = rest[at]!;
    if (arg.includes("=")) {
      label = arg.slice(arg.indexOf("=") + 1);
      rest.splice(at, 1);
    } else {
      label = rest[at + 1];
      rest.splice(at, 2);
    }
    if (!label) return code(ctx.fail("--label needs a name."));
  }
  const [action, providerArg] = rest;
  const provider = providerArg === "gemini" ? "google" : providerArg;
  const env = ctx.env ?? process.env;
  const read = ctx.readSecret ?? readSecret;

  switch (action) {
    case "set":
    case "add": {
      if (!provider) return code(ctx.fail(USAGE));
      if (provider === "demo") return code(ctx.fail("The demo model needs no key."));
      if (!ctx.pi.hasProvider(provider)) return code(ctx.fail(`Unknown provider "${provider}". \`fry models --all\` lists them; custom ones go under "providers" in config.json.`));
      let key: string;
      try {
        key = await read(`API key for ${provider}${label ? ` (${label})` : ""} (input hidden): `);
      } catch {
        return code(ctx.fail("Cancelled."));
      }
      if (!key) return code(ctx.fail("No key entered; nothing saved."));
      if (/\s/.test(key)) return code(ctx.fail("That key contains spaces; nothing saved."));
      let saved: string;
      try {
        if (action === "set") {
          ctx.auth.set(provider, key, label);
          saved = label ?? "default";
        } else {
          saved = ctx.auth.add(provider, key, label);
        }
      } catch (error) {
        return code(ctx.fail(error instanceof Error ? error.message : String(error)));
      }
      const count = ctx.auth.pool(provider).length;
      ctx.print(`Saved the ${provider} key "${saved}" (${lastFour(key)}) to ${ctx.auth.path}, readable only by you.${count > 1 ? ` ${provider} has ${count} keys; they are used in turn when one is rate-limited or refused.` : ""}`);
      const creds = await ctx.pi.credentials(provider);
      if (creds.env) ctx.print(`Note: ${creds.env} is set in your environment and is tried first.`);
      return 0;
    }
    case "list":
    case undefined: {
      const stored = new Set(ctx.auth.providers());
      const shown = new Set<string>([...Object.keys(KEY_PROVIDERS), ...stored]);
      // Providers with an environment key, beyond the main four.
      for (const p of ctx.pi.providerIds()) {
        if (shown.has(p) || p === "demo") continue;
        if ((await ctx.pi.credentials(p)).env) shown.add(p);
      }
      for (const p of shown) {
        const creds = await ctx.pi.credentials(p);
        const parts: string[] = [];
        if (creds.env) {
          const value = env[creds.env];
          parts.push(`✓ from ${creds.env}${value ? ` (${lastFour(value)})` : ""}`);
        }
        for (const k of ctx.auth.pool(p)) parts.push(`✓ ${k.label} ${lastFour(k.key)}`);
        ctx.print(`  ${p.padEnd(14)} ${parts.length > 0 ? parts.join("   ") : "· not set"}`);
      }
      return 0;
    }
    case "remove": {
      if (!provider) return code(ctx.fail(USAGE));
      if (ctx.auth.remove(provider, label)) {
        ctx.print(label ? `Removed the ${provider} key "${label}".` : `Removed the saved ${provider} keys.`);
        return 0;
      }
      return code(ctx.fail(label ? `No ${provider} key labelled "${label}".` : `No saved key for ${provider}.`));
    }
    default:
      return code(ctx.fail(USAGE));
  }
}

function code(_: void): number {
  return 1;
}
