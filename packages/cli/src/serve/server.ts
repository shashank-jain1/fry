import { goOnText, settle, takeOver, watchWanted } from "../handover.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { type ApprovalResponse, PERMISSION_MODES, type PermissionMode, type QuestionAnswer, SessionBusyError } from "@fry/core";
import { topLevel } from "../worker.js";
import { commandList, type CommandContext, message, promptText, runCommand, switchModel } from "./commands.js";
import { typedText } from "@fry/tui";
import type { GuiHost } from "./host.js";
import { type Attachable, Follower, type GuiSessionHandle, LiveSession, SseClient } from "./live.js";
import { RunRegistry } from "./runs.js";
import { boardFor, memoryView, modelsView, rewindPoints, runView, workflowRoutes } from "./views.js";

export interface GuiServerOptions {
  /** The web client's folder (packages/web/public). */
  staticDir: string;
  /** 0 or absent: a free port. */
  port?: number;
  /** Where to listen; 127.0.0.1 by default (§3). */
  host?: string;
  /** Fixed token, for tests; random otherwise. */
  token?: string;
  /** Close a live session this long after its last browser left, when it is idle. */
  idleMs?: number;
  /** Where errors are reported; never the response. */
  log?: (text: string) => void;
}

export const COOKIE = "fry_gui";
const MAX_BODY = 1024 * 1024;
const HEARTBEAT_MS = 15_000;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    text: string,
  ) {
    super(text);
  }
}

/** A loopback address: what pairing approvals and saving keys need (§3, §6). */
function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/**
 * The GUI's web server (Phase 7 §2). One instance per process: `fry serve` hosts it with the
 * worker host behind it, the TUI hosts it for /remote with its own session.
 */
export class GuiServer {
  readonly token: string;
  readonly runs = new RunRegistry();
  private readonly server: Server;
  private readonly lives = new Map<string, Attachable>();
  private readonly opening = new Map<string, Promise<Attachable>>();
  private readonly allowedHosts = new Set<string>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private offWanted: (() => void) | undefined;
  private readonly idleTimer: ReturnType<typeof setInterval>;
  private readonly sse = new Set<SseClient>();
  private port = 0;
  private listenHost: string;

  constructor(
    readonly host: GuiHost,
    private readonly opts: GuiServerOptions,
  ) {
    this.token = opts.token ?? randomBytes(32).toString("base64url");
    this.listenHost = opts.host ?? "127.0.0.1";
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        const status = error instanceof HttpError ? error.status : 500;
        if (status === 500) opts.log?.(`gui: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
        if (!res.headersSent) this.json(res, status, { error: status === 500 ? "Something went wrong in Fry. The server log has the details." : message(error) });
        else res.end();
      });
    });
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 0; // event streams stay open
    this.heartbeat = setInterval(() => {
      for (const c of this.sse) {
        if (c.open) c.comment("ping");
        else this.sse.delete(c);
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
    this.idleTimer = setInterval(() => void this.closeIdle(), 30_000);
    this.idleTimer.unref();
    // The terminal behind /remote looks itself.
    if (host.kind !== "remote" && host.dataDir)
      this.offWanted = watchWanted(
        host.dataDir,
        () => [...new Set(this.lives.values())].flatMap((l) => (l instanceof LiveSession ? [l.session] : [])),
        async (session) => {
          const live = [...this.lives.values()].find((l) => l instanceof LiveSession && l.session === session);
          await settle(session);
          if (live) await this.closeAttachable(live);
        },
      );
    // Live control's state shows in the status bar of the session that has it.
    host.live?.onChange(() => {
      for (const l of new Set(this.lives.values())) if (l instanceof LiveSession) l.scheduleState();
    });
  }

  /** Listen; resolves with the link to open (token in the fragment). */
  async start(): Promise<string> {
    await new Promise<void>((resolveListen, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.opts.port ?? 0, this.listenHost, () => resolveListen());
    });
    this.port = (this.server.address() as AddressInfo).port;
    const names = ["127.0.0.1", "localhost", "[::1]"];
    if (this.listenHost !== "127.0.0.1" && this.listenHost !== "localhost") {
      if (this.listenHost === "0.0.0.0" || this.listenHost === "::") {
        for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) names.push(a.family === "IPv6" ? `[${a.address}]` : a.address);
      } else names.push(this.listenHost.includes(":") ? `[${this.listenHost}]` : this.listenHost);
    }
    for (const n of names) this.allowedHosts.add(`${n}:${this.port}`.toLowerCase());
    // /remote: the terminal's session is there from the start.
    const fixed = this.host.fixed?.();
    if (fixed) this.register(fixed);
    return this.link();
  }

  /** The link with the token, for the host the server was asked to listen on. */
  link(hostName?: string): string {
    const h = hostName ?? (this.listenHost === "0.0.0.0" || this.listenHost === "::" ? "127.0.0.1" : this.listenHost.includes(":") ? `[${this.listenHost}]` : this.listenHost);
    return `http://${h}:${this.port}/#k=${this.token}`;
  }

  get address(): { host: string; port: number } {
    return { host: this.listenHost, port: this.port };
  }

  /** How many browser streams are attached, for the TUI's "remote: 1 viewer". */
  viewers(): number {
    let n = 0;
    for (const c of this.sse) if (c.open) n++;
    return n;
  }

  /** /remote: the TUI switched sessions; browsers on the old one follow to the new one. */
  async replaceFixed(previousId: string | undefined, handle: GuiSessionHandle): Promise<void> {
    const old = previousId ? this.lives.get(previousId) : undefined;
    const live = this.register(handle);
    if (old && old !== live) {
      for (const c of old.clients) c.send("switched", { from: previousId, to: live.currentId() });
      for (const [k, v] of this.lives) if (v === old) this.lives.delete(k);
      await old.close();
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.heartbeat);
    clearInterval(this.idleTimer);
    this.offWanted?.();
    for (const c of this.sse) c.end();
    const all = new Set(this.lives.values());
    this.lives.clear();
    for (const a of all) {
      if (a instanceof LiveSession) this.runs.stopAllFor(a);
      // The TUI's own session is closed by the TUI, not by stopping the server.
      if (a instanceof LiveSession && this.host.kind === "remote") {
        for (const c of a.clients) c.end();
        continue;
      }
      await a.close();
    }
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  // ── request handling ──────────────────────────────────────────

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    // DNS rebinding: a page on another name reaches this port with its own Host header.
    if (!this.allowedHosts.has(hostHeader)) throw new HttpError(421, "This server only answers on its own address.");
    const url = new URL(req.url ?? "/", `http://${hostHeader}`);
    const path = url.pathname;
    if (!path.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed.");
      return this.serveStatic(path, res);
    }
    const mutating = req.method !== "GET" && req.method !== "HEAD";
    const origin = req.headers.origin;
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    // A page on another site may make the browser send the cookie; it cannot set Origin to ours.
    if (mutating && (bearer === undefined || origin !== undefined) && origin !== `http://${hostHeader}`) throw new HttpError(403, "Requests must come from Fry's own page.");
    if (path === "/api/login" && req.method === "POST") {
      const body = await this.body(req);
      if (typeof body.token !== "string" || !this.tokenMatches(body.token)) throw new HttpError(401, "That link is not valid any more. Open the link `fry serve` printed.");
      res.setHeader("Set-Cookie", `${COOKIE}=${this.token}; HttpOnly; SameSite=Strict; Path=/`);
      return this.json(res, 200, { ok: true });
    }
    const cookie = /(?:^|;\s*)fry_gui=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    if (!this.tokenMatches(bearer ?? cookie ?? "")) throw new HttpError(401, "Not signed in. Open the link `fry serve` printed.");
    return this.route(req, res, url);
  }

  private tokenMatches(given: string): boolean {
    const a = Buffer.from(given);
    const b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private serveStatic(path: string, res: ServerResponse): void {
    const root = resolve(this.opts.staticDir);
    let rel: string;
    try {
      rel = decodeURIComponent(path);
    } catch {
      throw new HttpError(400, "Bad path.");
    }
    if (rel.includes("\0")) throw new HttpError(400, "Bad path.");
    let file = resolve(root, `.${normalize(`/${rel}`)}`);
    if (file !== root && !file.startsWith(root + sep)) throw new HttpError(404, "Not found.");
    let stat: ReturnType<typeof statSync> | undefined;
    try {
      stat = statSync(file);
    } catch {
      stat = undefined;
    }
    // The client is one page: any path without a file extension gets index.html.
    if (!stat?.isFile()) {
      if (extname(file)) throw new HttpError(404, "Not found.");
      file = join(root, "index.html");
    }
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    const body = readFileSync(file);
    res.writeHead(200, { "Content-Type": type, "Cache-Control": type.startsWith("text/html") ? "no-store" : "no-cache" });
    res.end(body);
  }

  private json(res: ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const type = req.headers["content-type"] ?? "";
    if (!type.startsWith("application/json")) throw new HttpError(415, "Send JSON.");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, "Too large.");
      chunks.push(chunk as Buffer);
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
      return value as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "The body is not a JSON object.");
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const parts = url.pathname.split("/").filter(Boolean).slice(1); // after "api"
    const q = url.searchParams;
    const [a, b, c, d] = parts;
    const loopback = isLoopback(req.socket.remoteAddress);

    if (method === "GET" && a === "info") {
      return this.json(res, 200, {
        version: this.host.version,
        kind: this.host.kind,
        defaultCwd: this.host.defaultCwd,
        home: homedir(),
        canOpen: this.host.open !== undefined,
        fixed: this.host.fixed?.().session.id,
        ...(this.host.theme ? { theme: this.host.theme } : {}),
        approvalDelayMs: this.host.approvalDelayMs ?? 400,
        modes: PERMISSION_MODES,
        local: loopback,
      });
    }
    if (a === "sessions" && !b) {
      if (method === "GET") return this.json(res, 200, this.sessionList(q));
      if (method === "POST") {
        if (!this.host.open) throw new HttpError(403, "This window drives the terminal's session only.");
        const body = await this.body(req);
        const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : this.host.defaultCwd;
        if (!isAbsolute(cwd)) throw new HttpError(400, "The folder must be an absolute path.");
        let isDir = false;
        try {
          isDir = statSync(cwd).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) throw new HttpError(400, `${cwd} is not a folder.`);
        const mode = PERMISSION_MODES.includes(body.mode as PermissionMode) ? (body.mode as PermissionMode) : undefined;
        const handle = await this.host.open({ cwd, ...(typeof body.model === "string" && body.model ? { model: body.model } : {}), ...(mode ? { mode } : {}) });
        const live = this.register(handle);
        return this.json(res, 200, { sessionId: live.currentId() });
      }
    }
    if (a === "sessions" && b) {
      const id = b;
      if (c === "open" && method === "POST") {
        const body = await this.body(req);
        const att = await this.openSession(id, body.takeover === true);
        return this.json(res, 200, { sessionId: att.currentId(), writable: att instanceof LiveSession });
      }
      const att = this.lives.get(id);
      if (!att) throw new HttpError(404, "That session is not open here. Open it first.");
      if (c === "events" && method === "GET") return this.stream(req, res, att, q);
      if (c === "state" && method === "GET") return this.json(res, 200, att.state());
      if (c === "close" && method === "POST") {
        if (att instanceof LiveSession && this.host.kind === "remote") return this.json(res, 200, { closed: false });
        // Leaving a session in the browser lets the terminal have it, unless it is still working.
        const working = att instanceof LiveSession && (att.session.busy || att.session.helpersAtWork.length > 0 || att.session.shellRunning || this.runs.activeFor(att) !== undefined);
        if (att.clients.size <= 1 && !working) await this.closeAttachable(att);
        return this.json(res, 200, { closed: true });
      }
      if (c === "run" && method === "GET") return this.json(res, 200, runView(this.host.log, d ?? "", this.runs));
      if (!(att instanceof LiveSession)) throw new HttpError(409, "This session is open in another Fry. It is shown read-only.");
      const live = att;
      const ctx: CommandContext = { host: this.host, live, runs: this.runs };
      if (method === "GET") {
        if (c === "commands") return this.json(res, 200, commandList(live));
        if (c === "rewind-points") return this.json(res, 200, rewindPoints(live));
        if (c === "models") return this.json(res, 200, await modelsView(this.host, live));
        if (c === "agent-models" && d) return this.json(res, 200, (await this.host.agentModels?.(d, live.handle.cwd)) ?? []);
        if (c === "board") return this.json(res, 200, boardFor(this.host.log, live.handle.cwd, this.runs));
        if (c === "memory") return this.json(res, 200, memoryView(live.handle.memory ?? this.host.memory?.(live.handle.cwd)));
        if (c === "workflows") return this.json(res, 200, await workflowRoutes.list(live));
        if (c === "gateway") return this.json(res, 200, this.gatewayView());
      }
      if (method === "POST" || method === "PUT") {
        const body = await this.body(req);
        switch (c) {
          case "prompt": {
            const text = typeof body.text === "string" ? body.text : "";
            if (!text.trim()) throw new HttpError(400, "Nothing to send.");
            if (text.startsWith("/") && !text.startsWith("//")) return this.json(res, 200, await runCommand(text, ctx));
            if (text.startsWith("!")) {
              if (live.session.busy || live.session.shellRunning) return this.json(res, 200, { level: "warning", text: "Wait for Fry to finish before running a command." });
              void live.session.runShell(text.slice(1)).catch((e: unknown) => live.notify("error", message(e)));
              return this.json(res, 200, {});
            }
            const send = text.startsWith("//") ? text.slice(1) : text;
            void live.session.prompt(promptText(live, send)).catch((e: unknown) => live.notify("error", message(e)));
            return this.json(res, 200, {});
          }
          case "command":
            return this.json(res, 200, await runCommand(typeof body.line === "string" ? body.line : "", ctx));
          case "abort":
            // Messages that waited go back to the browser that stopped the work.
            return this.json(res, 200, { returned: live.session.abort().map(typedText) });
          case "take-back": {
            const text = live.session.takeBack(typeof body.id === "string" ? body.id : undefined);
            if (text === undefined) throw new HttpError(409, "The model has that message already.");
            return this.json(res, 200, { text: typedText(text) });
          }
          case "send-now":
            if (!live.session.sendNow(String(body.id ?? ""))) throw new HttpError(409, "That message is not waiting any more.");
            return this.json(res, 200, {});
          case "answer": {
            const answers = Array.isArray(body.answers) ? body.answers.map(questionAnswer) : [];
            if (!live.session.answer(String(body.id ?? ""), answers)) throw new HttpError(409, "That question was already answered.");
            return this.json(res, 200, {});
          }
          case "object": {
            const text = typeof body.text === "string" ? body.text : "";
            if (!live.session.object(String(body.id ?? ""), text)) throw new HttpError(409, "That is no longer something you can change here. Just say what you want.");
            return this.json(res, 200, {});
          }
          case "respond": {
            const callId = typeof body.callId === "string" ? body.callId : "";
            const decision = body.decision;
            if (decision !== "allow-once" && decision !== "allow-session" && decision !== "deny") throw new HttpError(400, "decision must be allow-once, allow-session or deny.");
            const response: ApprovalResponse = { decision, ...(typeof body.feedback === "string" && body.feedback ? { feedback: body.feedback } : {}), ...(typeof body.command === "string" && body.command ? { command: body.command } : {}) };
            if (!this.runs.respond(live, callId, response)) {
              if (!live.session.pendingApprovals.some((r) => r.callId === callId)) throw new HttpError(409, "That request was already answered.");
              live.session.respond(callId, response);
            }
            return this.json(res, 200, {});
          }
          case "settings": {
            const out: unknown[] = [];
            if (typeof body.mode === "string") out.push(await runCommand(`/mode ${body.mode}`, ctx));
            if (typeof body.effort === "string") out.push(await runCommand(`/effort ${body.effort}`, ctx));
            if (typeof body.model === "string") out.push(await switchModel(ctx, body.model));
            live.scheduleState();
            return this.json(res, 200, out.find((r) => (r as { level?: string }).level === "warning") ?? {});
          }
          case "rewind": {
            const seq = Number(body.seq);
            if (!Number.isInteger(seq)) throw new HttpError(400, "seq must be a number.");
            if (live.session.busy) return this.json(res, 200, { level: "warning", text: "Wait for the current reply, or press Esc first." });
            const text = await live.session.rewind(seq, { files: body.files !== false, conversation: body.conversation !== false });
            return this.json(res, 200, { level: "success", text });
          }
          case "key": {
            if (!loopback) throw new HttpError(403, "Keys can only be saved from this computer.");
            if (!this.host.saveKey) throw new HttpError(404, "Saving keys is not available here.");
            const provider = typeof body.provider === "string" ? body.provider : "";
            const key = typeof body.key === "string" ? body.key.trim() : "";
            if (!/^[a-z0-9-]+$/.test(provider) || key.length < 8) throw new HttpError(400, "Give a provider and a key.");
            return this.json(res, 200, { level: "success", text: `Saved the ${provider} key in ${this.host.saveKey(provider, key)}.` });
          }
          case "memory":
            return this.json(res, 200, memoryView.change(live.handle.memory ?? this.host.memory?.(live.handle.cwd), body));
          case "workflows":
            if (d === "run") return this.json(res, 200, await workflowRoutes.run(ctx, body));
            if (d === "validate") return this.json(res, 200, workflowRoutes.validate(body));
            if (d === "file" && method === "PUT") return this.json(res, 200, workflowRoutes.save(live, body));
            if (d === "source") return this.json(res, 200, workflowRoutes.source(live, body));
            break;
          case "run":
            if (d && body.action === "stop") return this.json(res, 200, { stopped: this.runs.stop(d) });
            break;
          case "gateway": {
            if (!loopback) throw new HttpError(403, "Pairing requests can only be approved from this computer.");
            const gw = this.host.gateway;
            if (!gw) throw new HttpError(404, "The gateway is not available here.");
            try {
              return this.json(res, 200, { level: "success", text: gw.approve(String(body.code ?? "")) });
            } catch (error) {
              return this.json(res, 200, { level: "warning", text: message(error) });
            }
          }
          default:
            break;
        }
      }
      throw new HttpError(404, "No such action.");
    }
    if (method === "GET" && a === "folders") return this.json(res, 200, this.folders(q.get("path") ?? this.host.defaultCwd));
    throw new HttpError(404, "Not found.");
  }

  // ── sessions ──────────────────────────────────────────────────

  private sessionList(q: URLSearchParams) {
    const limit = Math.min(Number(q.get("limit") ?? 50) || 50, 200);
    const cwd = q.get("cwd") ?? undefined;
    const text = q.get("q")?.trim();
    const mark = (id: string) => {
      const att = this.lives.get(id);
      const holder = att ? undefined : this.host.log.leaseHolder(id);
      return { live: att instanceof LiveSession, ...(holder ? { elsewhere: holder.pid } : {}) };
    };
    if (this.host.kind === "remote") {
      const fixed = this.host.fixed?.();
      const row = fixed ? this.host.log.getSession(fixed.session.id) : undefined;
      return { sessions: row ? [{ ...row, ...mark(row.id) }] : [] };
    }
    if (text) {
      const hits = this.host.log.search(text, { limit, topLevelOnly: true });
      return { hits: hits.map((h) => ({ ...h, ...mark(h.sessionId) })) };
    }
    return { sessions: topLevel(this.host.log, cwd, limit).map((r) => ({ ...r, ...mark(r.id) })) };
  }

  /** Register a live session under its id; returns the one already there for the same session. */
  private register(handle: GuiSessionHandle): LiveSession {
    const existing = this.lives.get(handle.session.id);
    if (existing instanceof LiveSession && existing.session === handle.session) return existing;
    const live = new LiveSession(handle, this.host.log);
    live.extraState = () => {
      const run = this.runs.activeFor(live);
      const control = this.host.live;
      const liveStatus = control && control.session() === live.session ? control.status() : undefined;
      return { ...(run ? { run } : {}), runApprovals: this.runs.approvalsFor(live), ...(liveStatus ? { live: liveStatus } : {}) };
    };
    this.lives.set(handle.session.id, live);
    handle.session.subscribe((e) => {
      if (e.type === "session.switched") this.lives.set(e.to, live);
    });
    return live;
  }

  private async openSession(id: string, takeover: boolean): Promise<Attachable> {
    const row = this.host.log.findSession(id);
    if (!row) throw new HttpError(404, `No session matches "${id}".`);
    const current = this.lives.get(row.id);
    let atWork = false;
    if (current instanceof LiveSession) return current;
    if (current instanceof Follower) {
      if (!takeover) return current;
      if (!current.free()) {
        if (!this.host.dataDir) throw new HttpError(409, "The session is still open in another Fry.");
        try {
          atWork = await takeOver(this.host.log, this.host.dataDir, row.id, "browser");
        } catch (error) {
          throw new HttpError(409, message(error));
        }
        if (this.lives.get(row.id) !== current) return this.openSession(id, false);
      }
      this.lives.delete(row.id);
      const clients = [...current.clients];
      await current.close();
      void clients;
    }
    if (this.host.kind === "remote" || !this.host.open) throw new HttpError(403, "This window drives the terminal's session only.");
    const pending = this.opening.get(row.id);
    if (pending) return pending;
    const open = this.host.open;
    const promise = (async (): Promise<Attachable> => {
      try {
        const live = this.register(await open({ cwd: row.cwd, resumeId: row.id }));
        if (atWork) void live.session.prompt(goOnText("browser")).catch(() => {});
        return live;
      } catch (error) {
        if (error instanceof SessionBusyError) {
          const follower = new Follower(row.id, row.cwd, this.host.log, error.holder);
          this.lives.set(row.id, follower);
          return follower;
        }
        throw new HttpError(400, message(error));
      } finally {
        this.opening.delete(row.id);
      }
    })();
    this.opening.set(row.id, promise);
    return promise;
  }

  private stream(req: IncomingMessage, res: ServerResponse, att: Attachable, q: URLSearchParams): void {
    const header = Number(req.headers["last-event-id"]);
    const param = Number(q.get("after"));
    const after = Number.isInteger(header) && header > 0 ? header : Number.isInteger(param) && param > 0 ? param : 0;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write("retry: 1500\n\n");
    const client = new SseClient(res);
    this.sse.add(client);
    res.on("close", () => this.sse.delete(client));
    att.attach(client, after);
  }

  private async closeAttachable(att: Attachable): Promise<void> {
    for (const [k, v] of this.lives) if (v === att) this.lives.delete(k);
    if (att instanceof LiveSession) this.runs.stopAllFor(att);
    await att.close();
  }

  /** Close sessions nobody has watched for a while and that are not working (§2.1). */
  private async closeIdle(now = Date.now()): Promise<void> {
    if (this.host.kind === "remote") return;
    const idleMs = this.opts.idleMs ?? 10 * 60_000;
    for (const att of new Set(this.lives.values())) {
      if (att.clients.size > 0) continue;
      const since = (att as LiveSession | Follower).lastDetached;
      if (now - since < idleMs) continue;
      if (att instanceof LiveSession && (att.session.busy || att.session.helpersAtWork.length > 0 || att.session.shellRunning || this.runs.activeFor(att))) continue;
      await this.closeAttachable(att);
    }
  }

  private gatewayView() {
    const gw = this.host.gateway;
    if (!gw) return { available: false };
    return { available: true, status: gw.status(), pending: gw.pending(), allowed: gw.allowed(), hasToken: gw.hasToken() };
  }

  /** Folders under a path, names only, for the new-session picker. */
  private folders(path: string): { path: string; parent?: string; folders: string[] } {
    const dir = resolve(isAbsolute(path) ? path : this.host.defaultCwd);
    let names: string[] = [];
    try {
      names = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort((x, y) => x.localeCompare(y))
        .slice(0, 500);
    } catch {
      names = [];
    }
    const parent = resolve(dir, "..");
    return { path: dir, ...(parent !== dir ? { parent } : {}), folders: names };
  }
}

/** An answer from a browser, with only what an answer may hold. */
function questionAnswer(a: unknown): QuestionAnswer {
  const { choices, text } = (a ?? {}) as { choices?: unknown; text?: unknown };
  return {
    ...(Array.isArray(choices) ? { choices: choices.filter((c): c is number => Number.isInteger(c)) } : {}),
    ...(typeof text === "string" && text.trim() ? { text: text.trim() } : {}),
  };
}
