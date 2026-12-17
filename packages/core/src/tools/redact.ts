/** Environment variables whose values are secrets. */
const SECRET_ENV = /(^|_)(API_?KEY|KEY|TOKEN|SECRET|SECRET_KEY|PASSWORD|PASSWD|PASS|ACCESS_KEY|PAT|DSN|CREDENTIALS?)$|^(DATABASE|REDIS|MONGO(DB)?|POSTGRES|MYSQL|AMQP)_URL$/i;

/** Common key formats, matched even when the key did not come from the environment. */
const KEY_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /sk-(proj-)?[A-Za-z0-9_-]{32,}/g, // OpenAI
  /AIza[0-9A-Za-z_-]{35}/g, // Google
  /gh[pousr]_[A-Za-z0-9]{36,}/g, // GitHub
  /github_pat_[A-Za-z0-9_]{40,}/g, // GitHub fine-grained
  /glpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm
  /\b[sr]k_(live|test)_[A-Za-z0-9]{20,}/g, // Stripe
  /xapp-[A-Za-z0-9-]{10,}/g, // Slack app
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face
  /\b(aws_secret_access_key|aws_session_token)\s*[=:]\s*\S+/gi, // AWS credentials file lines
  /xox[abpr]-[A-Za-z0-9-]{10,}/g, // Slack
  /AKIA[0-9A-Z]{16}/g, // AWS access key id
  /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/g, // Telegram bot token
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
