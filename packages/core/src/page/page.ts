import { randomBytes } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { connect } from "node:net";
import { extname, join } from "node:path";
import type { Duplex } from "node:stream";
import { AllowlistProxy, isLoopback } from "../sandbox/proxy.js";
import { realPath } from "../tools/files.js";
import { ToolError } from "../tools/types.js";
import { Browser } from "./browser.js";
import { type AxNode, type PageElement, PageRefs, pageTree } from "./tree.js";

/** Where a page may take things from. */
export interface PageAccess {
  /** Hosts besides this machine, as in sandbox.allowDomains. Read at every request. */
  allowDomains: string[];
  /** While true, any host. */
  open(): boolean;
  /** Ports on this machine the user allowed. */
  ports: Set<number>;
  /** Reaches a server in one of Fry's sandboxed jobs. */
  job(port: number): Promise<Duplex | undefined>;
  /** Whether the project's own files may be shown, one by one. */
  mayRead(path: string): boolean;
  root: string;
}

export type PageAction = { click: string } | { hover: string } | { fill: string; text: string } | { press: string };

export interface PageProblem {
  kind: "error" | "warning" | "log";
  text: string;
}

export interface PageRequest {
  url: string;
  method: string;
  status?: number;
  error?: string;
}

const LOAD_MS = 20_000;
const QUIET_MS = 300;
const SETTLE_MS = 4000;
const FIND_MS = 3000;
const KEEP = 200;
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".wasm": "application/wasm", ".woff": "font/woff", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".map": "application/json" };

type Json = Record<string, unknown>;

/** One page in a browser of its own, for testing what Fry builds. */
export class Page {
  private refs = new PageRefs();
  private elements = new Map<string, PageElement>();
  private inflight = new Map<string, PageRequest>();
  private lastBusy = 0;
  /** What came since the last answer, and all of it. */
  private fresh: PageProblem[] = [];
  readonly console: PageProblem[] = [];
  readonly requests: PageRequest[] = [];
  private loaded = false;
  private width = 1280;

  private constructor(
    private readonly browser: Browser,
    private readonly proxy: AllowlistProxy,
    private readonly session: string,
    /** Files of the project are served under a name nobody else on this machine can guess. */
    private readonly filesHost: string,
    private readonly closedPorts: Set<number>,
  ) {}

  static async start(file: string, access: PageAccess): Promise<Page> {
    const filesHost = `files-${randomBytes(12).toString("hex")}.localhost`;
    const closedPorts = new Set<number>();
    const proxy = new AllowlistProxy({
      allowDomains: access.allowDomains,
      open: () => access.open(),
      // Fry's own jobs first. Whatever else runs on this machine only on the ports the user allowed.
      local: async (port) => {
        const job = await access.job(port);
        if (job) return job;
        if (access.open() || access.ports.has(port)) return onThisMachine(port);
        closedPorts.add(port);
        return undefined;
      },
      own: { host: filesHost, serve: (url, res) => serveFile(access, url, res) },
    });
    const port = await proxy.startOnPort();
    let browser: Browser | undefined;
    try {
      browser = await Browser.start(file, `http://127.0.0.1:${port}`);
      const { targetId } = await browser.call("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await browser.call("Target.attachToTarget", { targetId, flatten: true });
      const page = new Page(browser, proxy, String(sessionId), filesHost, closedPorts);
      await page.prepare();
      return page;
    } catch (error) {
      browser?.close();
      await proxy.stop();
      throw new ToolError(`The browser for testing pages could not start: ${(error as Error).message}`);
    }
  }

  get running(): boolean {
    return this.browser.running;
  }

  async close(): Promise<void> {
    this.browser.close();
    await this.proxy.stop();
  }

  private call(method: string, params: Json = {}, ms?: number): Promise<Json> {
    return this.browser.call(method, params, this.session, ms);
  }

  private async prepare(): Promise<void> {
    const on = (event: string, run: (p: Json) => void) => this.browser.on(event, (p, s) => (s === this.session ? run(p) : undefined));
    on("Runtime.consoleAPICalled", (p) => {
      const text = ((p.args as Json[]) ?? []).map((a) => (a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : String(a.description ?? a.type))).join(" ");
      this.problem(p.type === "error" || p.type === "assert" ? "error" : p.type === "warning" ? "warning" : "log", text);
    });
    on("Runtime.exceptionThrown", (p) => {
      const d = (p.exceptionDetails ?? {}) as { text?: string; exception?: { description?: string; value?: unknown } };
      this.problem("error", d.exception?.description ?? `${d.text ?? "Uncaught"} ${String(d.exception?.value ?? "")}`.trim());
    });
    // The browser's own words: a missing file, a blocked request.
    on("Log.entryAdded", (p) => {
      const e = p.entry as { level?: string; text?: string; url?: string };
      if ((e.level === "error" || e.level === "warning") && !/favicon\.ico$/.test(e.url ?? "")) this.problem(e.level, `${e.text}${e.url ? ` (${this.shown(e.url)})` : ""}`);
    });
    on("Page.javascriptDialogOpening", (p) => {
      this.problem("log", `[${String(p.type)} dialog, closed by Fry] ${String(p.message)}`);
      void this.call("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    });
    on("Page.loadEventFired", () => {
      this.loaded = true;
    });
    on("Network.requestWillBeSent", (p) => {
      const r = p.request as { url: string; method: string };
      // A stream that never ends must not keep Fry waiting.
      if (/^(data|blob):/.test(r.url) || p.type === "EventSource" || p.type === "WebSocket") return;
      const entry = { url: r.url, method: r.method };
      this.inflight.set(String(p.requestId), entry);
      if (this.requests.push(entry) > KEEP) this.requests.shift();
      this.lastBusy = Date.now();
    });
    on("Network.responseReceived", (p) => {
      const entry = this.inflight.get(String(p.requestId));
      if (entry) entry.status = (p.response as { status: number }).status;
    });
    const done = (p: Json) => {
      const entry = this.inflight.get(String(p.requestId));
      if (!entry) return;
      if (p.errorText && !p.canceled) entry.error = String(p.errorText);
      this.inflight.delete(String(p.requestId));
      this.lastBusy = Date.now();
    };
    on("Network.loadingFinished", done);
    on("Network.loadingFailed", done);
    await Promise.all([...["Page", "Runtime", "Network", "DOM", "Log", "Accessibility"].map((d) => this.call(`${d}.enable`)), this.browser.call("Browser.setDownloadBehavior", { behavior: "deny" })]);
    await this.resize(this.width);
  }

  private problem(kind: PageProblem["kind"], text: string): void {
    const p = { kind, text: text.slice(0, 1000) };
    this.fresh.push(p);
    if (this.fresh.length > KEEP) this.fresh.shift();
    if (this.console.push(p) > KEEP) this.console.shift();
  }

  async resize(width: number): Promise<void> {
    this.width = Math.round(Math.min(Math.max(width, 240), 2560));
    const mobile = this.width < 600;
    await this.call("Emulation.setDeviceMetricsOverride", { width: this.width, height: mobile ? 844 : 800, deviceScaleFactor: 1, mobile });
  }

  /** The address for a file of the project. */
  fileAddress(path: string): string {
    return `http://${this.filesHost}/${path.split("/").map(encodeURIComponent).join("/")}`;
  }

  /** An address as the model wrote it: a project file is its path. */
  shown(url: string): string {
    const own = `http://${this.filesHost}/`;
    if (!url.startsWith(own)) return url;
    try {
      return decodeURIComponent(url.slice(own.length));
    } catch {
      return url.slice(own.length);
    }
  }

  async open(url: string): Promise<void> {
    this.loaded = false;
    this.fresh = [];
    // What the page said before would look like it still says it.
    this.console.length = 0;
    this.requests.length = 0;
    this.inflight.clear();
    this.refs = new PageRefs();
    const out = await this.call("Page.navigate", { url }, LOAD_MS);
    if (out.errorText) throw new ToolError(`${this.shown(url)} did not open: ${this.why(String(out.errorText))}`);
    const end = Date.now() + LOAD_MS;
    while (!this.loaded && Date.now() < end) await sleep(30);
    await this.settle();
    const answer = this.requests.findLast((r) => r.url.split("#")[0] === url.split("#")[0]);
    // The proxy's own refusal would otherwise look like the page.
    if (answer?.status === 502 && isLoopback(new URL(url).hostname)) throw new ToolError(`Nothing answers at ${url}.`);
    if (answer?.status === 403 && this.proxy.blocked.length > 0) throw new ToolError(`${url} is not allowed.`, undefined, "refused");
  }

  private why(error: string): string {
    return error.includes("TUNNEL_CONNECTION_FAILED") ? "nothing answers there, or the address is not allowed" : error;
  }

  /** Until nothing is being loaded for a moment, or a few seconds passed. */
  private async settle(): Promise<void> {
    const end = Date.now() + SETTLE_MS;
    this.lastBusy = Math.max(this.lastBusy, Date.now() - QUIET_MS + 100);
    while (Date.now() < end && (this.inflight.size > 0 || Date.now() - this.lastBusy < QUIET_MS)) await sleep(30);
  }

  async tree(): Promise<string[]> {
    const { nodes } = await this.call("Accessibility.getFullAXTree");
    const { lines, elements } = pageTree(nodes as AxNode[], this.refs);
    this.elements = elements;
    return lines;
  }

  async act(action: PageAction): Promise<void> {
    if ("press" in action) await this.press(action.press);
    else if ("fill" in action) await this.fill(await this.find(action.fill), action.text);
    else await this.point(await this.find("click" in action ? action.click : action.hover), "click" in action);
    await this.settle();
  }

  /** An element by its reference, or by its name as the page shows it. Waits a moment for one that is still coming. */
  private async find(what: string): Promise<PageElement> {
    const known = this.elements.get(what);
    if (known) return known;
    const end = Date.now() + FIND_MS;
    for (;;) {
      await this.tree();
      const all = [...this.elements.values()];
      const byRef = this.elements.get(what);
      if (byRef) return byRef;
      const wanted = what.trim().toLowerCase();
      const exact = all.filter((e) => e.name.toLowerCase() === wanted);
      const found = exact.length > 0 ? exact : all.filter((e) => e.name.toLowerCase().includes(wanted));
      if (found.length === 1) return found[0]!;
      if (found.length > 1) throw new ToolError(`"${what}" fits ${found.length} elements: ${found.slice(0, 6).map((e) => `${e.ref} ${e.role} "${e.name}"`).join(", ")}. Use a reference.`, undefined, "fix-arguments");
      if (/^e\d+$/.test(what) || Date.now() > end) {
        const near = all.slice(0, 30).map((e) => `${e.ref} ${e.role} "${e.name.slice(0, 40)}"`);
        throw new ToolError(`There is no ${/^e\d+$/.test(what) ? what : `button, link or field called "${what}"`} on the page now. There is: ${near.join(", ") || "nothing to use"}.`, undefined, "changed");
      }
      await sleep(150);
    }
  }

  private async point(e: PageElement, click: boolean): Promise<void> {
    await this.call("DOM.scrollIntoViewIfNeeded", { backendNodeId: e.node }).catch(() => {});
    const { quads } = await this.call("DOM.getContentQuads", { backendNodeId: e.node }).catch(() => ({ quads: [] }));
    const quad = (quads as number[][])[0];
    if (!quad) throw new ToolError(`${e.ref} "${e.name}" cannot be clicked: it is not visible.`);
    const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
    const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
    const cover = await this.on(e.node, `function (x, y) { const hit = document.elementFromPoint(x, y); if (!hit || this.contains(hit) || hit.contains(this) || (this.labels && [...this.labels].some((l) => l.contains(hit)))) return ""; return hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : hit.className && typeof hit.className === "string" ? "." + hit.className.trim().split(/\\s+/)[0] : ""); }`, [x, y]);
    // A person could not click it either: that is worth knowing in a test.
    if (cover) throw new ToolError(`${e.ref} "${e.name}" cannot be clicked: <${String(cover)}> lies over it.`);
    const mouse = (type: string, more: Json = {}) => this.call("Input.dispatchMouseEvent", { type, x, y, ...more });
    await mouse("mouseMoved");
    if (!click) return;
    await mouse("mousePressed", { button: "left", buttons: 1, clickCount: 1 });
    await mouse("mouseReleased", { button: "left", clickCount: 1 });
  }

  private async fill(e: PageElement, text: string): Promise<void> {
    const kind = await this.on(
      e.node,
      `function (text) {
        if (this.disabled || this.readOnly) return "locked";
        if (this instanceof HTMLSelectElement) {
          const o = [...this.options].find((o) => o.label.trim() === text || o.value === text);
          if (!o) return "options:" + [...this.options].map((o) => o.label.trim()).join(", ");
          this.value = o.value; this.dispatchEvent(new Event("input", { bubbles: true })); this.dispatchEvent(new Event("change", { bubbles: true })); return "done";
        }
        if (this instanceof HTMLInputElement && (this.type === "checkbox" || this.type === "radio")) { const want = !/^(off|false|no|0|)$/i.test(text); if (this.checked !== want) this.click(); return "done"; }
        if (this instanceof HTMLInputElement && /^(date|time|datetime-local|month|week|color|range)$/.test(this.type)) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(this, text);
          this.dispatchEvent(new Event("input", { bubbles: true })); this.dispatchEvent(new Event("change", { bubbles: true })); return this.value === text ? "done" : "value:" + this.type;
        }
        this.focus();
        if (this.select) this.select(); else if (this.isContentEditable) document.getSelection().selectAllChildren(this); else return "other";
        return "type";
      }`,
      [text],
    );
    const k = String(kind);
    if (k === "type") {
      if (text === "") await this.key("Delete", 46);
      else await this.call("Input.insertText", { text });
    } else if (k === "locked") throw new ToolError(`${e.ref} "${e.name}" is disabled or read-only.`);
    else if (k.startsWith("options:")) throw new ToolError(`${e.ref} has no option "${text}". Its options: ${k.slice(8)}.`, undefined, "fix-arguments");
    else if (k.startsWith("value:")) throw new ToolError(`"${text}" is not a ${k.slice(6)} the field takes (dates are 2026-12-31).`, undefined, "fix-arguments");
    else if (k !== "done") throw new ToolError(`${e.ref} (${e.role}) takes no text.`, undefined, "fix-arguments");
  }

  private async press(keys: string): Promise<void> {
    const parts = keys.split("+");
    const name = parts.pop() || "+";
    const modifiers = parts.reduce((n, m) => n | ({ alt: 1, ctrl: 2, control: 2, cmd: 4, meta: 4, shift: 8 }[m.toLowerCase()] ?? 0), 0);
    const known = KEYS[name.toLowerCase()];
    if (known) return this.key(known[0], known[1], modifiers, known[2]);
    if ([...name].length !== 1) throw new ToolError(`There is no key "${name}". Use one character or ${Object.values(KEYS).map((k) => k[0]).join(", ")}.`, undefined, "fix-arguments");
    return this.key(name, name.toUpperCase().charCodeAt(0), modifiers, modifiers & 7 ? undefined : name);
  }

  private async key(key: string, code: number, modifiers = 0, text?: string): Promise<void> {
    const base = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, windowsVirtualKeyCode: code, modifiers };
    await this.call("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text } : {}) });
    await this.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  private async on(node: number, fn: string, args: unknown[]): Promise<unknown> {
    const { object } = await this.call("DOM.resolveNode", { backendNodeId: node }).catch(() => {
      throw new ToolError("That element is no longer on the page. Look at the tree again.", undefined, "changed");
    });
    const out = await this.call("Runtime.callFunctionOn", { functionDeclaration: fn, objectId: (object as { objectId: string }).objectId, arguments: args.map((value) => ({ value })), returnByValue: true });
    return (out.result as { value?: unknown } | undefined)?.value;
  }

  private async read<T>(expression: string): Promise<T | undefined> {
    const out = await this.call("Runtime.evaluate", { expression, returnByValue: true });
    return (out.result as { value?: T } | undefined)?.value;
  }

  /** Until the page shows this text, or no longer does. */
  async waitText(text: string, shown: boolean, ms: number): Promise<boolean> {
    const wanted = JSON.stringify(text.replace(/\s+/g, " ").trim().toLowerCase());
    // Values typed into fields count: to the person looking they are text too.
    const expression = `[document.title, document.body?.innerText ?? "", ...[...document.querySelectorAll("input:not([type=password]),textarea")].map((f) => f.value)].join("\\n").replace(/\\s+/g, " ").toLowerCase().includes(${wanted})`;
    const end = Date.now() + ms;
    for (;;) {
      if ((await this.read<boolean>(expression).catch(() => undefined)) === shown) return true;
      if (Date.now() > end) return false;
      await sleep(80);
    }
  }

  async where(): Promise<{ url: string; title: string }> {
    const at = (await this.read<{ url: string; title: string }>("({ url: location.href, title: document.title })").catch(() => undefined)) ?? { url: "", title: "" };
    return { url: this.shown(at.url), title: at.title };
  }

  async picture(): Promise<{ data: string; mimeType: string; width: number; height: number }> {
    const { data } = await this.call("Page.captureScreenshot", { format: "jpeg", quality: 75 });
    return { data: String(data), mimeType: "image/jpeg", width: this.width, height: this.width < 600 ? 844 : 800 };
  }

  /** What the console said since the last call of this. */
  news(): PageProblem[] {
    const out = this.fresh;
    this.fresh = [];
    return out;
  }

  /** Hosts the page asked for and did not get. */
  blocked(): string[] {
    const ports = [...this.closedPorts].map((p) => `localhost:${p}`);
    this.closedPorts.clear();
    return [...new Set([...this.proxy.takeBlocked().map((b) => b.host), ...ports])];
  }
}

const KEYS: Record<string, [name: string, code: number, text?: string]> = {
  enter: ["Enter", 13, "\r"], tab: ["Tab", 9], escape: ["Escape", 27], esc: ["Escape", 27], backspace: ["Backspace", 8], delete: ["Delete", 46], space: [" ", 32, " "],
  arrowup: ["ArrowUp", 38], arrowdown: ["ArrowDown", 40], arrowleft: ["ArrowLeft", 37], arrowright: ["ArrowRight", 39], home: ["Home", 36], end: ["End", 35], pageup: ["PageUp", 33], pagedown: ["PageDown", 34],
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A server on this machine, on either of its own addresses. */
export async function onThisMachine(port: number): Promise<Duplex | undefined> {
  for (const host of ["127.0.0.1", "::1"]) {
    const socket = await new Promise<Duplex | undefined>((done) => {
      const s = connect({ host, port });
      s.once("connect", () => done(s));
      s.once("error", () => done(undefined));
    });
    if (socket) return socket;
  }
  return undefined;
}

/** A file of the project, when it is inside it and may be read. */
function serveFile(access: PageAccess, url: URL, res: ServerResponse): void {
  const refuse = (status: number, text: string) => void res.writeHead(status, { "content-type": "text/plain" }).end(text);
  let path: string;
  try {
    path = realPath(join(access.root, decodeURIComponent(url.pathname)));
    if (statSync(path).isDirectory()) path = realPath(join(path, "index.html"));
    if (!statSync(path).isFile()) return refuse(404, "Not found");
  } catch {
    return refuse(404, "Not found");
  }
  if (!access.mayRead(path)) return refuse(403, "Not allowed");
  res.writeHead(200, { "content-type": TYPES[extname(path).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
  createReadStream(path).on("error", () => res.destroy()).pipe(res);
}
