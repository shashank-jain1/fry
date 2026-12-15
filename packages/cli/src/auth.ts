import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Providers whose API keys Fry can store, and the environment variable that overrides each. */
export const KEY_PROVIDERS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

/**
 * API keys saved with `fry auth set`, in `auth.json` in the config folder, readable only by
 * the user (mode 0600). Environment variables always win over stored keys. A system keyring
 * backend can replace this file later; this machine has none installed.
 */
export class AuthStore {
  readonly path: string;

  constructor(configDir: string) {
    this.path = join(configDir, "auth.json");
  }

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8")) as { keys?: Record<string, string> };
      return data.keys ?? {};
    } catch {
      return {};
    }
  }

  private write(keys: Record<string, string>): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ keys }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  get(provider: string): string | undefined {
    return this.read()[provider];
  }

  set(provider: string, key: string): void {
    this.write({ ...this.read(), [provider]: key });
  }

  remove(provider: string): boolean {
    const keys = this.read();
    if (!(provider in keys)) return false;
    delete keys[provider];
    this.write(keys);
    return true;
  }

  providers(): string[] {
    return Object.keys(this.read()).sort();
  }

  /** Every stored key, for redaction. */
  values(): string[] {
    return Object.values(this.read());
  }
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
