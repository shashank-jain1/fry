import {
  type AgentSpec,
  createModelResolver,
  FallbackProvider,
  type ModelInfo,
  modelRef,
  ROLES,
  type RoleTable,
} from "@fry/core";
import {
  catalogDate,
  checkCustomProvider,
  type CustomProviderConfig,
  detectOllama,
  loadCatalog,
  MODEL_ALIASES,
  PiProvider,
  refreshCatalog,
} from "@fry/providers";
import type { AuthStore } from "./auth.js";
import type { FryConfig } from "./config.js";
import { isOffline, localProviders } from "./offline.js";

export interface BuildProviderOptions {
  version: string;
  auth: Pick<AuthStore, "pool">;
  /** Fry's data folder, where `fry models --refresh` keeps catalog.json. */
  dataDir: string;
  /** Agent backends `agent/<id>` may name (another part of Phase 4 fills this). */
  agents?: () => AgentSpec[];
  /** Ask a local Ollama for its models; default: unless config says `"ollama": false`. */
  ollama?: boolean;
  /** For tests. */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface BuiltProvider {
  /** What sessions use: the catalog behind a fallback wrapper. Its resolveModel understands roles and aliases. */
  provider: FallbackProvider;
  /** The catalog itself, for `fry models` and `fry auth`. */
  pi: PiProvider;
  /** Resolves `role:<name>`, `agent/<id>`, user aliases, built-in aliases, `provider/model` and bare ids. */
  resolve: (ref: string) => ModelInfo | undefined;
  /** Models for the roles that are set and resolve. */
  roles: Partial<Record<(typeof ROLES)[number], ModelInfo>>;
  /** Offline: the model servers on this computer, with their addresses. */
  here?: Record<string, string>;
  /** Problems found in config (bad provider entries, unknown role models), for notices. */
  notices: string[];
}

const onlyHere = (m: ModelInfo | undefined, here: Record<string, CustomProviderConfig>): ModelInfo | undefined => (m && (m.provider === "demo" || here[m.provider]) ? m : undefined);

/**
 * Build the model provider from config: pi-ai's catalog, custom endpoints (config
 * `providers`, a detected Ollama, the models.dev catalog file), key pools from the auth
 * store, and the fallback chains. Config providers win over Ollama, which wins over the catalog.
 */
export async function buildProvider(config: FryConfig, opts: BuildProviderOptions): Promise<BuiltProvider> {
  const notices: string[] = [];
  let custom: Record<string, CustomProviderConfig> = { ...loadCatalog(opts.dataDir) };
  const configured = config.providers ?? {};
  if (opts.ollama ?? config.ollama !== false) {
    if (!configured.ollama) {
      const ollama = await detectOllama({ ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.env ? { env: opts.env } : {}) });
      if (ollama) custom.ollama = ollama;
    }
  }
  for (const [id, entry] of Object.entries(configured)) {
    const problems = checkCustomProvider(id, entry);
    if (problems.length > 0) notices.push(`Ignoring custom provider "${id}": ${problems.join("; ")}.`);
    else custom[id] = entry;
  }

  if (isOffline()) custom = localProviders(custom);

  const pi = new PiProvider({
    version: opts.version,
    keys: (p) => opts.auth.pool(p).map((k) => ({ label: k.label, key: k.key })),
    customProviders: custom,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  // Offline, a model somewhere else is no model at all.
  const known = isOffline() ? Object.assign(Object.create(pi) as PiProvider, { resolveModel: (ref: string) => onlyHere(pi.resolveModel(ref), custom), listModels: () => pi.listModels().filter((x) => onlyHere(x, custom)) }) : pi;
  const resolve = createModelResolver({
    provider: known,
    ...(config.roles ? { roles: config.roles } : {}),
    ...(config.aliases ? { aliases: config.aliases } : {}),
    ...(opts.agents ? { agents: opts.agents } : {}),
  });
  const provider = new FallbackProvider(known, { chains: config.fallback ?? {}, resolve, ...(opts.agents ? { agents: opts.agents } : {}) });

  const roles: BuiltProvider["roles"] = {};
  for (const role of ROLES) {
    const ref = config.roles?.[role];
    if (!ref) continue;
    const model = resolve(`role:${role}`);
    if (model) roles[role] = model;
    else notices.push(`Role ${role} names "${ref}", which is not a known model; the session model is used instead.`);
  }
  for (const [key, chain] of Object.entries(config.fallback ?? {})) {
    if (key !== "*" && !resolve(key)) notices.push(`Fallback chain for unknown model "${key}" is ignored.`);
    for (const ref of chain) if (!resolve(ref)) notices.push(`Fallback model "${ref}" is not a known model and is skipped.`);
  }
  return { provider, pi: known, resolve, roles, notices, ...(isOffline() ? { here: Object.fromEntries(Object.entries(custom).map(([id, p]) => [id, p.baseUrl])) } : {}) };
}

// ── fry models ────────────────────────────────────────────────

export interface Style {
  fg(color: "success" | "faint" | "muted" | "accent" | "warning", text: string): string;
  bold(text: string): string;
}

const PLAIN: Style = { fg: (_c, t) => t, bold: (t) => t };

export interface ModelsCommandContext {
  pi: PiProvider;
  dataDir: string;
  config?: Pick<FryConfig, "aliases" | "roles">;
  /** Resolver from buildProvider, for roles and user aliases. */
  resolve?: (ref: string) => ModelInfo | undefined;
  style?: Style;
  print: (line: string) => void;
  /** For tests: the models.dev download. */
  fetch?: typeof fetch;
}

/**
 * `fry models [--all] [--refresh]`: aliases and roles, then models grouped by provider with
 * credential marks. Providers without credentials are counted, and listed with `--all`.
 * `--refresh` first downloads models.dev into the data folder. Returns the exit code.
 */
export async function modelsCommand(opts: { all?: boolean; refresh?: boolean }, ctx: ModelsCommandContext): Promise<number> {
  const t = ctx.style ?? PLAIN;
  const { pi, print } = ctx;
  const resolve = ctx.resolve ?? ((ref: string) => pi.resolveModel(ref));

  if (opts.refresh) {
    try {
      const result = await refreshCatalog(ctx.dataDir, ctx.fetch ?? globalThis.fetch);
      print(`Fetched ${result.providers} providers (${result.models} models) that pi-ai does not ship from models.dev into ${result.path}.`);
      for (const [id, entry] of Object.entries(loadCatalog(ctx.dataDir))) if (!pi.hasProvider(id)) pi.addCustomProvider(id, entry);
    } catch (error) {
      print(t.fg("warning", `Could not refresh from models.dev: ${error instanceof Error ? error.message : String(error)}`));
      return 1;
    }
    print("");
  }

  const models = pi.listModels();
  const byProvider = new Map<string, ModelInfo[]>();
  for (const m of models) byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
  const creds = new Map<string, Awaited<ReturnType<PiProvider["credentials"]>>>();
  await Promise.all([...byProvider.keys()].map(async (p) => creds.set(p, await pi.credentials(p))));
  const ok = (m: ModelInfo | undefined) => (m ? (creds.get(m.provider)?.configured ?? false) : false);
  const mark = (yes: boolean) => (yes ? t.fg("success", "✓") : t.fg("faint", "·"));

  print(t.bold("Aliases"));
  const aliases = { ...MODEL_ALIASES, ...(ctx.config?.aliases ?? {}) };
  const width = Math.max(...Object.keys(aliases).map((a) => a.length), 6);
  for (const [alias, ref] of Object.entries(aliases)) {
    const model = resolve(alias);
    print(`  ${mark(ok(model))} ${alias.padEnd(width)}  ${t.fg("muted", model ? modelRef(model) : `${ref} (unknown)`)}`);
  }
  const roles: RoleTable = ctx.config?.roles ?? {};
  const setRoles = Object.entries(roles).filter(([, ref]) => typeof ref === "string" && ref);
  if (setRoles.length > 0) {
    print("");
    print(t.bold("Roles"));
    for (const [role, ref] of setRoles) {
      const model = resolve(`role:${role}`);
      print(`  ${mark(ok(model))} ${role.padEnd(10)}  ${t.fg("muted", model ? `${ref} → ${modelRef(model)}` : `${ref} (unknown model)`)}`);
    }
  }

  const providers = [...byProvider.keys()].sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  const hidden: string[] = [];
  for (const p of providers) {
    const c = creds.get(p)!;
    if (!c.configured && !opts.all) {
      hidden.push(p);
      continue;
    }
    const list = byProvider.get(p)!;
    const source = c.configured ? t.fg("success", `✓ ${credentialText(p, c)}`) : t.fg("faint", "· no key");
    print("");
    const name = pi.providerName(p);
    print(`${t.bold(name)}${name === p ? "" : ` ${t.fg("faint", p)}`}  ${source}  ${t.fg("faint", `${list.length} model${list.length === 1 ? "" : "s"}`)}`);
    const idWidth = Math.min(Math.max(...list.map((m) => m.id.length)), 48);
    for (const m of list) print(`  ${m.id.padEnd(idWidth)}  ${t.fg("faint", `${formatK(m.contextWindow).padStart(5)} ctx  ${price(m)}`)}`);
  }
  print("");
  if (hidden.length > 0) print(t.fg("faint", `${hidden.length} more provider${hidden.length === 1 ? " has" : "s have"} no key: ${hidden.join(", ")}. \`fry models --all\` lists their models; \`fry auth add <provider>\` saves a key.`));
  const refreshed = catalogDate(ctx.dataDir);
  print(t.fg("faint", `Use a model with --model provider/model-id or /model.${refreshed ? ` models.dev catalog from ${refreshed.slice(0, 10)}.` : " `fry models --refresh` adds providers from models.dev."}`));
  return 0;
}

function credentialText(provider: string, c: { env?: string; stored: string[]; keyless?: boolean }): string {
  if (provider === "demo") return "offline";
  if (c.keyless) return "no key needed";
  const parts: string[] = [];
  if (c.env) parts.push(`from ${c.env}`);
  if (c.stored.length > 0) parts.push(`saved key${c.stored.length === 1 ? "" : "s"} ${c.stored.join(", ")}`);
  return parts.join(" + ") || "configured";
}

/** The main providers first, demo last. */
function order(provider: string): number {
  const i = ["anthropic", "google", "openai", "openrouter"].indexOf(provider);
  return provider === "demo" ? 100 : i >= 0 ? i : 10;
}

function price(m: ModelInfo): string {
  if (!m.cost) return "no price known";
  if (m.cost.input === 0 && m.cost.output === 0) return "$0";
  return `$${m.cost.input}/$${m.cost.output} per M`;
}

function formatK(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}
