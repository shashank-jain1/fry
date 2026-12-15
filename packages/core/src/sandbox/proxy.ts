import { lookup as dnsLookup } from "node:dns/promises";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { DEFAULT_PORTS, domainAllowed, normalizeHost } from "./policy.js";

export interface ProxyOptions {
  /** `host`, `host:port`, `*.host` or `.host`. Without a port an entry covers ports 80 and 443. */
  allowDomains: readonly string[];
  /**
   * Names that may resolve to a loopback, private or link-local address (an internal registry, say).
   * Same patterns as allowDomains; the name must be on allowDomains as well. An address written out
   * in allowDomains (`127.0.0.1:8080`, `localhost:3000`) needs no entry here: naming it is consent.
   */
  allowPrivate?: readonly string[];
  /** Replaces DNS. For tests. */
  lookup?: (host: string) => Promise<string[]>;
  /** Default 15 s. */
  connectTimeoutMs?: number;
}

export interface BlockedHost {
  /** The name as asked for; with `:port` when the port was the reason. */
  host: string;
  count: number;
  reason: "not-allowed" | "port" | "private-address";
}

type Decision = { ok: true; addresses: string[] } | { ok: false; status: number; message: string };

/**
 * A forward proxy on a Unix socket that lets sandboxed commands reach the hosts on a list and nothing
 * else. It handles `CONNECT host:port` (HTTPS and anything else tunnelled) and plain `http://` requests.
 * A refused host is never looked up or contacted; the refusal says what to add to the settings, and
 * is kept for `takeBlocked()` so the tool result can name it.
 */
export class AllowlistProxy {
  private server: Server | undefined;
  private path: string | undefined;
  private readonly sockets = new Set<Duplex>();
  private readonly refused = new Map<string, BlockedHost>();
  private readonly timeout: number;

  constructor(private readonly options: ProxyOptions) {
    this.timeout = options.connectTimeoutMs ?? 15_000;
  }

  /** Where the proxy listens, once started. */
  get socketPath(): string | undefined {
    return this.path;
  }

  /** Hosts refused since the last `takeBlocked()`. */
  get blocked(): BlockedHost[] {
    return [...this.refused.values()].map((b) => ({ ...b }));
  }

  /** The refused hosts, and forget them. */
  takeBlocked(): BlockedHost[] {
    const taken = this.blocked;
    this.refused.clear();
    return taken;
  }

  async start(socketPath: string): Promise<void> {
    if (this.server) throw new Error("The proxy is already running.");
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    removeSocket(socketPath);
    const server = createServer();
    server.requestTimeout = 0; // long downloads are fine
    server.on("connection", (socket) => this.track(socket));
    server.on("request", (req, res) => {
      this.onRequest(req, res).catch(() => res.destroy());
    });
    server.on("connect", (req, client: Duplex, head: Buffer) => {
      this.onConnect(req, client, head).catch(() => client.destroy());
    });
    server.on("clientError", (_error, socket) => {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      else socket.destroy();
    });
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(socketPath, () => {
        server.off("error", fail);
        done();
      });
    });
    server.on("error", () => {}); // a late listener error must not take the process down
    chmodSync(socketPath, 0o600);
    this.server = server;
    this.path = socketPath;
  }

  async stop(): Promise<void> {
    const { server, path } = this;
    if (!server) return;
    this.server = undefined;
    this.path = undefined;
    const closed = new Promise<void>((done) => server.close(() => done()));
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await closed;
    if (path) removeSocket(path);
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL | undefined;
    try {
      url = new URL(req.url ?? "");
    } catch {
      // handled below
    }
    if (!url || url.protocol !== "http:") {
      respond(res, 400, "Fry sandbox proxy: send absolute http:// URLs here, and use CONNECT for everything else");
      return;
    }
    const host = normalizeHost(url.hostname);
    const port = url.port ? Number(url.port) : 80;
    const decision = await this.decide(host, port);
    if (!decision.ok) {
      req.resume();
      respond(res, decision.status, decision.message);
      return;
    }
    let upstream: Socket;
    try {
      upstream = await this.open(decision.addresses, port);
    } catch (error) {
      req.resume();
      respond(res, 502, `Fry sandbox proxy: could not reach ${host}:${port}: ${(error as Error).message}`);
      return;
    }
    if (res.destroyed) {
      upstream.destroy();
      return;
    }
    const headers = { ...req.headers };
    for (const name of HOP_BY_HOP) delete headers[name];
    const forward = httpRequest({
      // With createConnection and no agent, the request uses exactly this socket.
      createConnection: () => upstream,
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, host: url.host, connection: "close" },
      setHost: false,
    });
    forward.on("response", (answer) => {
      const answerHeaders = { ...answer.headers };
      for (const name of HOP_BY_HOP) delete answerHeaders[name];
      res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answerHeaders);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    forward.on("error", (error) => {
      if (res.headersSent) res.destroy();
      else respond(res, 502, `Fry sandbox proxy: ${host}:${port} failed: ${error.message}`);
    });
    res.on("close", () => {
      forward.destroy();
      upstream.destroy();
    });
    req.on("error", () => forward.destroy());
    req.pipe(forward);
  }

  private async onConnect(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    const target = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url ?? "");
    const port = target ? Number(target[2]) : 0;
    if (!target || port < 1 || port > 65535) {
      refuse(client, 400, "Fry sandbox proxy: CONNECT needs host:port");
      return;
    }
    const host = normalizeHost(target[1]!);
    const decision = await this.decide(host, port);
    if (!decision.ok) {
      refuse(client, decision.status, decision.message);
      return;
    }
    let upstream: Socket;
    try {
      upstream = await this.open(decision.addresses, port);
    } catch (error) {
      refuse(client, 502, `Fry sandbox proxy: could not reach ${host}:${port}: ${(error as Error).message}`);
      return;
    }
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    // When either side goes away, so does the other: no half-open tunnels left behind.
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  }

  /** Allowlist first; only an allowed name is looked up, and only public addresses are kept. */
  private async decide(host: string, port: number): Promise<Decision> {
    const { allowDomains, allowPrivate = [] } = this.options;
    if (!domainAllowed(host, allowDomains, port)) {
      if (domainAllowed(host, allowDomains)) {
        this.note(`${host}:${port}`, "port");
        return {
          ok: false,
          status: 403,
          message: `blocked by Fry sandbox: ${host} is allowed on ports ${DEFAULT_PORTS.join(" and ")} only (add ${host}:${port} to sandbox.allowDomains)`,
        };
      }
      this.note(host, "not-allowed");
      return {
        ok: false,
        status: 403,
        message: `blocked by Fry sandbox: ${host} is not on the allowlist (add it to sandbox.allowDomains)`,
      };
    }
    let addresses: string[];
    if (isIP(host)) addresses = [host];
    else {
      try {
        addresses = this.options.lookup
          ? await this.options.lookup(host)
          : (await dnsLookup(host, { all: true })).map((a) => a.address);
      } catch (error) {
        return { ok: false, status: 502, message: `Fry sandbox proxy: could not resolve ${host}: ${(error as Error).message}` };
      }
    }
    // The connection goes to an address checked here, never to a second lookup of the name.
    const named = isIP(host) !== 0 || host === "localhost" || host.endsWith(".localhost");
    const usable = named || domainAllowed(host, allowPrivate) ? addresses : addresses.filter((a) => !isPrivateAddress(a));
    if (usable.length === 0) {
      this.note(host, "private-address");
      return {
        ok: false,
        status: 403,
        message: `blocked by Fry sandbox: ${host} resolves to a private or local address (${addresses[0] ?? "none"})`,
      };
    }
    return { ok: true, addresses: usable };
  }

  private note(host: string, reason: BlockedHost["reason"]): void {
    const entry = this.refused.get(host);
    if (entry) entry.count++;
    else if (this.refused.size < MAX_REMEMBERED) this.refused.set(host, { host, count: 1, reason });
  }

  /** Connect to the first address that answers. */
  private async open(addresses: string[], port: number): Promise<Socket> {
    let last: Error = new Error("no address");
    for (const address of addresses.slice(0, 4)) {
      try {
        return await new Promise<Socket>((done, fail) => {
          const socket = connect({ host: address, port });
          const timer = setTimeout(() => socket.destroy(new Error("timed out")), this.timeout);
          socket.once("connect", () => {
            clearTimeout(timer);
            socket.off("error", fail);
            socket.on("error", () => socket.destroy());
            this.track(socket);
            done(socket);
          });
          socket.once("error", (error) => {
            clearTimeout(timer);
            socket.destroy();
            fail(error);
          });
        });
      } catch (error) {
        last = error as Error;
      }
    }
    throw last;
  }

  private track(socket: Duplex): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
  }
}

/** A line for the tool result, or "" when nothing was refused. */
export function formatBlocked(blocked: readonly BlockedHost[]): string {
  if (blocked.length === 0) return "";
  const lines = blocked.map((b) => {
    const times = b.count > 1 ? ` (${b.count} times)` : "";
    if (b.reason === "port") return `${b.host}: the port is not allowed${times}; add ${b.host} to sandbox.allowDomains`;
    if (b.reason === "private-address") return `${b.host} resolves to a private or local address${times}`;
    return `${b.host} is not on the allowlist${times}; add it to sandbox.allowDomains`;
  });
  return `[sandbox blocked network access: ${lines.join("; ")}]`;
}

/** A command that tries thousands of names must not fill memory or the tool result. */
const MAX_REMEMBERED = 100;

const HOP_BY_HOP = ["connection", "proxy-connection", "proxy-authorization", "proxy-authenticate", "keep-alive", "te", "trailer", "upgrade"];

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 127], // unspecified and loopback
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv6");
}

/** Loopback, private, link-local, carrier-NAT, multicast and reserved addresses, IPv4-mapped ones included. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true; // not an address at all: do not connect
  if (family === 4) return PRIVATE.check(address, "ipv4");
  const mapped = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return PRIVATE.check(mapped[1]!, "ipv4");
  return PRIVATE.check(address, "ipv6");
}

function respond(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.destroyed) return;
  const body = `${message}\n`;
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(body), connection: "close" });
  res.end(body);
}

function refuse(client: Duplex, status: number, message: string): void {
  if (client.destroyed) return;
  const body = `${message}\n`;
  const reason = status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Bad Gateway";
  client.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

function removeSocket(path: string): void {
  try {
    if (lstatSync(path).isSocket()) rmSync(path, { force: true });
  } catch {
    // nothing there
  }
}
