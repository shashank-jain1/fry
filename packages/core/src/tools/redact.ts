/** Environment variables whose values are secrets. */
const SECRET_ENV = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_ACCESS_KEY|^GH_TOKEN|^GITHUB_TOKEN)$/;

/** Common key formats, matched even when the key did not come from the environment. */
const KEY_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /sk-(proj-)?[A-Za-z0-9_-]{32,}/g, // OpenAI
  /AIza[0-9A-Za-z_-]{35}/g, // Google
  /gh[pousr]_[A-Za-z0-9]{36,}/g, // GitHub
  /xox[abpr]-[A-Za-z0-9-]{10,}/g, // Slack
  /AKIA[0-9A-Z]{16}/g, // AWS access key id
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g, // Telegram bot token
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/**
 * Replaces secrets with [redacted] before text is logged or sent to a model.
 * Built once per session from the environment.
 */
export class Redactor {
  private readonly values: string[];

  constructor(env: NodeJS.ProcessEnv = process.env, extra: string[] = []) {
    const fromEnv = Object.entries(env)
      .filter(([k, v]) => SECRET_ENV.test(k) && typeof v === "string" && v.length >= 12)
      .map(([, v]) => v as string);
    // Longest first, so a key that contains another is replaced whole.
    this.values = [...new Set([...fromEnv, ...extra.filter((v) => v.length >= 12)])].sort((a, b) => b.length - a.length);
  }

  redact(text: string): string {
    let out = text;
    for (const value of this.values) if (out.includes(value)) out = out.split(value).join("[redacted]");
    for (const pattern of KEY_PATTERNS) out = out.replace(pattern, "[redacted]");
    return out;
  }
}
