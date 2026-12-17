/**
 * Webhook triggers (Phase 5 §8): `POST /hooks/<name>`, signed with HMAC-SHA256, starts a run
 * whose result is delivered like a scheduled job's. Off unless configured; localhost by default.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PermissionMode } from "@fry/core";
import type { Delivery } from "@fry/core";

export interface WebhookHook {
  /** "env:NAME", "auth:<name>" (Fry's key file) or the secret itself. */
  secret: string;
  /** github: X-Hub-Signature-256 ("sha256=<hex>"); fry (default): X-Fry-Signature, the same format. */
  signature?: "github" | "fry";
  prompt?: string;
  workflow?: string;
  cwd?: string;
  mode?: PermissionMode;
  model?: string;
  /** "local", or "<platform>:<chatId>" such as "telegram:12345". */
  deliver?: string;
  budget?: { usd?: number; tokens?: number };
}

export interface WebhooksConfig {
  port?: number;
  host?: string;
  hooks?: Record<string, WebhookHook>;
}

export interface HookEvent {
  name: string;
  hook: WebhookHook;
  body: string;
  /** The body parsed as JSON when it is JSON, else the text. */
  payload: unknown;
  id: string;
}

export const MAX_BODY = 256 * 1024;
const QUEUE_LIMIT = 10;

export function parseDelivery(text: string | undefined, fallback: Delivery): Delivery {
  if (!text || text === "local") return text === "local" ? "local" : fallback;
  const at = text.indexOf(":");
  if (at <= 0) throw new Error(`"${text}" is not a destination: use local, or platform:chatId such as telegram:12345.`);
  return { platform: text.slice(0, at), chatId: text.slice(at + 1) };
}

export function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/**
 * The listener. `run` is called for each accepted event, one at a time per hook; events past
 * the queue limit get 429. Hooks whose secret cannot be resolved are left out, with a warning.
 */
export class WebhookServer {
  private server: Server | undefined;
  private readonly busy = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, number>();
  private readonly hooks = new Map<string, { hook: WebhookHook; secret: string }>();
  private seq = 0;
  private readonly seen = new Set<string>();

  constructor(
    private readonly config: WebhooksConfig,
    private readonly opts: { resolveSecret(ref: string): string | undefined; run(event: HookEvent): Promise<void>; log(line: string): void },
  ) {
    for (const [name, hook] of Object.entries(config.hooks ?? {})) {
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) {
        opts.log(`webhooks: "${name}" is not a valid hook name (letters, digits, - and _); left out.`);
        continue;
      }
      const secret = hook.secret ? opts.resolveSecret(hook.secret) : undefined;
      if (!secret) {
        opts.log(`webhooks: hook "${name}" has no usable secret (${hook.secret ? `could not read ${hook.secret}` : "none set"}); left out. Every hook needs one.`);
        continue;
      }
      if (!hook.prompt && !hook.workflow) {
        opts.log(`webhooks: hook "${name}" has neither a prompt nor a workflow; left out.`);
        continue;
      }
      this.hooks.set(name, { hook, secret });
    }
  }

  names(): string[] {
    return [...this.hooks.keys()];
  }

  /** Starts listening; resolves with the address. */
  async start(): Promise<{ host: string; port: number }> {
    const host = this.config.host ?? "127.0.0.1";
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        // Never let one request take the gateway down.
        this.opts.log(`webhooks: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end('{"error":"internal error"}');
        } else res.destroy();
      });
    });
    // Slow or idle unauthenticated connections are cut off.
    this.server.requestTimeout = 15_000;
    this.server.headersTimeout = 10_000;
    this.server.maxConnections = 64;
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.config.port ?? 8787, host, () => resolve());
    });
    const addr = this.server.address();
    return { host, port: typeof addr === "object" && addr ? addr.port : (this.config.port ?? 8787) };
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server?.closeAllConnections?.();
    await Promise.allSettled(this.busy.values());
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const m = /^\/hooks\/([^/?#]+)\/?(?:\?.*)?$/.exec(req.url ?? "");
    if (req.method !== "POST" || !m) return reply(404, { error: "not found" });
    // Hook names are plain [A-Za-z0-9_-], so the raw path segment is compared without decoding.
    const name = m[1]!;
    const entry = this.hooks.get(name);
    if (!entry) return reply(404, { error: "no such hook" });
    let body: string;
    try {
      body = await readBody(req);
    } catch {
      return reply(413, { error: `body over ${MAX_BODY} bytes` });
    }
    const header = entry.hook.signature === "github" ? "x-hub-signature-256" : "x-fry-signature";
    const given = String(req.headers[header] ?? "");
    const expected = sign(entry.secret, body);
    if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return reply(401, { error: "bad signature" });
    // A signed delivery is accepted once: GitHub's X-GitHub-Delivery or Fry's X-Fry-Delivery id,
    // or else the body's signature, is remembered for the last 1,000 deliveries.
    const delivery = `${name}:${String(req.headers["x-github-delivery"] ?? req.headers["x-fry-delivery"] ?? "") || expected}`;
    if (this.seen.has(delivery)) return reply(409, { error: "already delivered" });
    this.seen.add(delivery);
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!);
    const waiting = this.waiting.get(name) ?? 0;
    if (waiting >= QUEUE_LIMIT) return reply(429, { error: "too many events waiting" });
    let payload: unknown = body;
    try {
      payload = JSON.parse(body);
    } catch {
      // not JSON: the text is the payload
    }
    const id = `hook_${Date.now().toString(36)}${(++this.seq).toString(36)}`;
    reply(202, { accepted: true, id });
    this.waiting.set(name, waiting + 1);
    const previous = this.busy.get(name) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        this.waiting.set(name, (this.waiting.get(name) ?? 1) - 1);
        await this.opts.run({ name, hook: entry.hook, body, payload, id });
      })
      .catch((error) => this.opts.log(`webhooks: ${name}: ${error instanceof Error ? error.message : String(error)}`));
    this.busy.set(name, next);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
