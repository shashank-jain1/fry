import net from "node:net";
import type { CustomProviderConfig } from "@fry/providers";
import { staysLocal } from "./assistant/whisper.js";
import type { FryConfig } from "./config.js";

/**
 * Offline mode (Phase 16 §3): one switch, and nothing Fry does leaves this computer. Two layers. What
 * would need the internet is not offered: cloud models, agents, MCP servers, web search, Gemini Live.
 * And Fry's own process refuses every connection that does not end here, whoever asks for it, so a
 * mistake in the first layer sends nothing. Commands run in the sandbox without a network.
 */
let on = false;
const stopped = new Map<string, number>();
const plainConnect = net.Socket.prototype.connect;

export const isOffline = (): boolean => on;

/** An address on this computer. */
export function isHere(host: string | undefined): boolean {
  const h = (host ?? "localhost").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return h === "" || h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "::" || h === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(h) || /^::ffff:127(?:\.\d{1,3}){3}$/.test(h);
}

export function staysHere(url: string | undefined): boolean {
  try {
    return url !== undefined && isHere(new URL(url).hostname);
  } catch {
    return false;
  }
}

export class OfflineError extends Error {
  readonly code = "EOFFLINE";
  constructor(what: string) {
    super(`Offline mode: ${what} was not reached. Nothing was sent. Start Fry without --offline for that.`);
  }
}

/** From now on this process, and what it starts of Fry, stays on this computer. */
export function goOffline(): void {
  process.env.FRY_OFFLINE = "1";
  if (on) return;
  on = true;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // net.connect hands over its arguments already sorted: [options, callback].
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const o = (first !== null && typeof first === "object" ? first : typeof first === "string" && Number.isNaN(Number(first)) ? { path: first } : { host: typeof args[1] === "string" ? args[1] : undefined }) as { host?: string; path?: string | null };
    if (!o.path && !isHere(o.host)) {
      stopped.set(o.host!, (stopped.get(o.host!) ?? 0) + 1);
      process.nextTick(() => this.destroy(new OfflineError(o.host!)));
      return this;
    }
    return (plainConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof plainConnect;
}

/** For tests. */
export function goOnline(): void {
  on = false;
  delete process.env.FRY_OFFLINE;
  stopped.clear();
  net.Socket.prototype.connect = plainConnect;
}

/** Models that Ollama itself runs on its own servers. */
const CLOUD_MODEL = /(?:^|[:-])cloud$/i;

/** The model servers on this computer, without the models that only pass through them. */
export function localProviders(all: Record<string, CustomProviderConfig>): Record<string, CustomProviderConfig> {
  return Object.fromEntries(
    Object.entries(all)
      .filter(([, p]) => staysHere(p.baseUrl))
      .map(([id, p]) => [id, { ...p, models: p.models.filter((m) => !CLOUD_MODEL.test(m.id)) }] as const)
      .filter(([, p]) => p.models.length > 0),
  );
}

/** The settings without what needs the internet. */
export function offlineConfig(config: FryConfig, platform: NodeJS.Platform = process.platform): FryConfig {
  const { search, exec, live, assistant, ...rest } = config;
  const voice = live?.voice;
  const { stt, ...quiet } = voice ?? {};
  return {
    ...rest,
    offline: true,
    ollama: true,
    updates: { check: false },
    permissions: { ...config.permissions, deny: [...(config.permissions?.deny ?? []), "web_fetch", ...(staysHere(search?.searxng) ? [] : ["web_search"])], ...(platform === "linux" ? {} : { commands: "ask" as const }) },
    // Where there is no sandbox to keep a command off the network, each one is asked about.
    ...(platform === "linux" ? { sandbox: { ...config.sandbox, enabled: true, network: "off" as const } } : {}),
    ...(staysHere(search?.searxng) ? { search: search! } : {}),
    ...(exec?.backend === "docker" ? { exec: { ...exec, docker: { ...exec.docker, network: "none" as const } } } : {}),
    ...(live ? { live: { ...live, ...(voice ? { voice: { ...quiet, ...(staysLocal(stt) ? { stt: stt! } : {}) } } : {}) } } : {}),
    ...(assistant ? { assistant: { ...assistant, engine: "local" as const } } : {}),
  };
}

export interface OfflineFacts {
  model?: string;
  /** Where the model answers, when it is on this computer. */
  at?: string;
  config: FryConfig;
  speech: boolean;
  platform?: NodeJS.Platform;
}

/** `fry offline` and /offline: what is used, whether it leaves this computer, and what tried to. */
export function offlineReport(f: OfflineFacts): string {
  const linux = (f.platform ?? process.platform) === "linux";
  const row = (what: string, how: string) => `  ${what.padEnd(16)}${how}`;
  if (!on)
    return [
      "Fry is not in offline mode: what you write, and the files it reads for it, go to the model you chose.",
      "`fry --offline` (or `\"offline\": true` in the config) keeps everything on this computer. It needs a model that runs here, such as one from Ollama.",
    ].join("\n");
  return [
    "Offline mode: nothing Fry does leaves this computer.",
    row("Model", f.model ? `${f.model}${f.at ? `, at ${f.at}` : ""}` : "none on this computer yet: install Ollama (ollama.com) and get one, e.g. `ollama pull qwen3`"),
    row("Commands", linux ? "in the sandbox, without a network" : "each is asked about before it runs, as this system has no way to keep one off the network"),
    row("The web", f.config.search?.searxng ? "search with your own SearXNG here; no pages are fetched" : "no search, no pages"),
    row("Other agents", "off, as they talk to their own servers"),
    row("MCP servers", "off, as Fry cannot see where they connect to"),
    row("Voice", f.speech ? "understood here" : "none here: `fry hey setup` gets it"),
    row("Chats", "the gateway is off; /remote works on this computer only"),
    stopped.size === 0 ? "Fry's own process has tried to reach no other computer." : `Stopped before anything was sent: ${[...stopped].map(([h, n]) => (n > 1 ? `${h} (${n} times)` : h)).join(", ")}.`,
    "Not covered: apps that Fry uses for you with live control, such as your browser, and hooks from your own settings. They connect as they always do.",
  ].join("\n");
}
