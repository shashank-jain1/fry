import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Providers whose API keys Fry can store, and the environment variable that overrides each. */
export const KEY_PROVIDERS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  /** Speech to text for Fry Live's voice only (Phase 8 §14.3). */
  groq: "GROQ_API_KEY",
  /** Web search only (Phase 13 §3). */
  brave: "BRAVE_API_KEY",
};

/** One saved key. Only the label and the last four characters are ever shown. */
export interface StoredKey {
  label: string;
  key: string;
  /** ISO time it was added. */
  added?: string;
}

interface AuthFile {
  version?: number;
  /** Phase 4: several labelled keys per provider, in the order they were added. */
  pools?: Record<string, StoredKey[]>;
  /** Phase 1–3 format, one key per provider. Still read; written too, so an older Fry keeps working. */
  keys?: Record<string, string>;
}

/** The label a provider's first key gets. */
export const DEFAULT_LABEL = "default";

/**
 * API keys saved with `fry auth set` and `fry auth add`, in `auth.json` in the config folder,
 * readable only by the user (mode 0600). Each provider has a pool of labelled keys, used in
 * the order they were added, after the environment's key. A system keyring backend can
 * replace this file later; this machine has none installed.
 */
export class AuthStore {
  readonly path: string;

  constructor(configDir: string) {
    this.path = join(configDir, "auth.json");
  }

  private read(): Record<string, StoredKey[]> {
    if (!existsSync(this.path)) return {};
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8")) as AuthFile;
      if (data.pools && typeof data.pools === "object") {
        const out: Record<string, StoredKey[]> = {};
        for (const [p, list] of Object.entries(data.pools)) {
          const keys = Array.isArray(list) ? list.filter((k) => k && typeof k.key === "string" && k.key && typeof k.label === "string") : [];
          if (keys.length > 0) out[p] = keys;
        }
        return out;
      }
      const out: Record<string, StoredKey[]> = {};
      for (const [p, key] of Object.entries(data.keys ?? {})) if (typeof key === "string" && key) out[p] = [{ label: DEFAULT_LABEL, key }];
      return out;
    } catch {
      return {};
    }
  }

  private write(pools: Record<string, StoredKey[]>): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const keys: Record<string, string> = {};
    for (const [p, list] of Object.entries(pools)) if (list[0]) keys[p] = list[0].key;
    const file: AuthFile = { version: 2, pools, keys };
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** The first stored key for a provider. */
  get(provider: string): string | undefined {
    return this.read()[provider]?.[0]?.key;
  }

  /** A provider's keys, in the order they were added. */
  pool(provider: string): StoredKey[] {
    return this.read()[provider] ?? [];
  }

  /** Save the provider's default key (`fry auth set`), replacing the key with that label and keeping any others. */
  set(provider: string, key: string, label = DEFAULT_LABEL): void {
    const pools = this.read();
    const list = pools[provider] ?? [];
    const at = list.findIndex((k) => k.label === label);
    const entry: StoredKey = { label, key, added: new Date().toISOString() };
    if (at >= 0) list[at] = entry;
    else list.unshift(entry);
    pools[provider] = list;
    this.write(pools);
  }

  /**
   * Add a key to a provider's pool (`fry auth add`). Without a label the first key is
   * "default" and later ones "key2", "key3", … Returns the label used; throws if the label is
   * taken or the key is already saved.
   */
  add(provider: string, key: string, label?: string): string {
    const pools = this.read();
    const list = pools[provider] ?? [];
    if (list.some((k) => k.key === key)) throw new Error(`That key is already saved for ${provider} as "${list.find((k) => k.key === key)!.label}".`);
    let name = label?.trim();
    if (name && !/^[\w.@-]{1,32}$/.test(name)) throw new Error("A label may use letters, digits, '.', '_', '@' and '-', up to 32 characters.");
    if (name && list.some((k) => k.label === name)) throw new Error(`${provider} already has a key labelled "${name}".`);
    if (!name) {
      name = list.length === 0 ? DEFAULT_LABEL : `key${list.length + 1}`;
      for (let n = list.length + 1; list.some((k) => k.label === name); n++) name = `key${n}`;
    }
    list.push({ label: name, key, added: new Date().toISOString() });
    pools[provider] = list;
    this.write(pools);
    return name;
  }

  /** Remove one labelled key, or every key of the provider when no label is given. */
  remove(provider: string, label?: string): boolean {
    const pools = this.read();
    const list = pools[provider];
    if (!list) return false;
    if (label === undefined) delete pools[provider];
    else {
      const kept = list.filter((k) => k.label !== label);
      if (kept.length === list.length) return false;
      if (kept.length > 0) pools[provider] = kept;
      else delete pools[provider];
    }
    this.write(pools);
    return true;
  }

  providers(): string[] {
    return Object.keys(this.read()).sort();
  }

  /** Every stored key, for redaction. */
  values(): string[] {
    return Object.values(this.read()).flatMap((list) => list.map((k) => k.key));
  }
}

/** A key as its last four characters, the only part `fry auth list` shows. */
export function lastFour(key: string): string {
  return key.length < 8 ? "••••" : `…${key.slice(-4)}`;
}

/** Show a key as its first and last few characters only. */
export function maskKey(key: string): string {
  return key.length <= 12 ? "••••" : `${key.slice(0, 7)}…${key.slice(-4)}`;
}

/** Read a secret from the terminal without echoing it, or from piped stdin. */
export async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const done = (result: string | Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      if (result instanceof Error) reject(result);
      else resolve(result.trim());
    };
    const onData = (data: string) => {
      for (const ch of data) {
        if (ch === "\r" || ch === "\n") return done(value);
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}
