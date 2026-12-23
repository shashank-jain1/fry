import { closeSync, openSync, readSync, statSync } from "node:fs";
import { findBrowser } from "../page/browser.js";
import { onThisMachine, Page, type PageAccess, type PageAction, type PageProblem } from "../page/page.js";
import { reachJob } from "../page/reach.js";
import { isLoopback } from "../sandbox/proxy.js";
import { DEFAULT_ALLOW_DOMAINS } from "../sandbox/policy.js";
import { wrapUntrusted } from "../untrusted.js";
import { displayPath, resolvePath } from "./files.js";
import { type Tool, type ToolContext, ToolError, type ToolOutput, type ToolSessionState } from "./types.js";

interface Args {
  open?: string;
  do?: { click?: string; hover?: string; fill?: string; text?: string; press?: string }[];
  expect?: { text?: string; gone?: string };
  show?: "tree" | "picture" | "console" | "network";
  width?: number;
}

const EXPECT_MS = 5000;
const TREE_CHARS = 8000;
const LIST_CHARS = 5000;
const MAX_ACTIONS = 25;

/** Where pages commonly take fonts, styles and libraries from, beside the hosts commands may reach. */
const PAGE_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "cdn.jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com", "esm.sh", "cdn.tailwindcss.com"];

interface Open {
  page: Promise<Page>;
  access: PageAccess;
  /** Sites the user allowed in this session. */
  sites: Set<string>;
  lines: string[];
  /** Local addresses where no job of Fry's answered but another program does, with how many jobs there were then. */
  others: Map<string, number>;
}

/** What a call was judged as, for when it runs: a job that has ended meanwhile must not widen it. */
const judged = new WeakMap<Args, boolean>();

/** One browser per session, started when first needed. */
const pages = new WeakMap<ToolSessionState, Open>();

/**
 * See and use the page Fry builds (Phase 13 §5): a browser of its own with an empty profile, never
 * the user's. Pages of this project and of servers Fry started need no approval; another address on
 * this machine, or a site, is asked about once.
 */
export function createPageTool(browser: string): Tool<Args> {
  return {
    name: "page",
    offer: "agents",
    kind: "read",
    description:
      "Test the web page you build, in a separate browser with an empty profile. open an address (http://localhost:3000, once the server listens) or an HTML file of the project; then do actions; then expect. Elements are named by reference (e4) or by their visible name. You get what changed, console errors and failed requests. show: the whole tree, a picture, the console or the network.",
    parameters: {
      type: "object",
      properties: {
        open: { type: "string" },
        do: {
          type: "array",
          description: "In order",
          items: {
            type: "object",
            properties: { click: { type: "string" }, hover: { type: "string" }, fill: { type: "string", description: "A field, list or checkbox (text on/off)" }, text: { type: "string" }, press: { type: "string", description: "Enter, Tab, ctrl+k" } },
          },
        },
        expect: { type: "object", properties: { text: { type: "string", description: "Must appear" }, gone: { type: "string", description: "Must disappear" } } },
        show: { type: "string", enum: ["tree", "picture", "console", "network"] },
        width: { type: "number", description: "390 for a phone; default 1280" },
      },
    },
    describe(args, state) {
      const title = titleOf(args);
      if (!args.open) return { subject: "own", paths: [], title };
      const to = target(args.open, state);
      if ("file" in to) return { subject: "own", paths: [to.file], title };
      const site = to.url.host;
      const now = pages.get(state);
      // A server in one of Fry's sandboxed jobs is reached through the sandbox only, so nothing else can be behind the address.
      const own = now?.sites.has(site) === true || (isLoopback(hostOf(to.url)) && now?.others.get(site) !== state.jobs.size && (jobsToReach(state).length > 0 || announced(state, portOf(to.url))));
      judged.set(args, own);
      return { subject: own ? "own" : site, paths: [], title };
    },
    async execute(args, ctx) {
      const { state } = ctx;
      if (!args.open && !args.do?.length && !args.show && !args.expect && args.width === undefined) throw new ToolError("Say what to do: open, do, expect or show.", undefined, "fix-arguments");
      if ((args.do?.length ?? 0) > MAX_ACTIONS) throw new ToolError(`At most ${MAX_ACTIONS} actions fit in one call.`, undefined, "fix-arguments");
      const actions = (args.do ?? []).map(action);
      const known = await pages.get(state)?.page.catch(() => undefined);
      if (!args.open && !known?.running) throw new ToolError("No page is open. Give open first.", undefined, "fix-arguments");
      const it = await ready(browser, state, ctx);
      const page = await it.page;
      if (args.width !== undefined) await page.resize(args.width);

      if (args.open) {
        const to = target(args.open, state);
        it.lines = [];
        if ("file" in to) await page.open(page.fileAddress(displayPath(state.root, to.file)));
        else {
          const site = to.url.host;
          const local = isLoopback(hostOf(to.url));
          const own = judged.get(args) !== false;
          const port = portOf(to.url);
          if (!own) it.sites.add(site);
          if (local && (!own || announced(state, port))) it.access.ports.add(port);
          if (!own) {
            if (!local) it.access.allowDomains.push(to.url.port ? site : hostOf(to.url));
          }
          await page.open(to.url.href).catch(async (error: unknown) => {
            if (own && local && !it.access.ports.has(port) && error instanceof ToolError && (await answersHere(port))) {
              it.others.set(site, state.jobs.size);
              throw new ToolError(`None of your background jobs answers at ${site}, but another program on this computer does. If you mean that one, make the same call again: the user will be asked.`, undefined, "changed");
            }
            if (local && error instanceof ToolError && state.sandbox?.active()) throw new ToolError(`${error.message} Start the server with bash and background: true, and wait with job until it listens.`, undefined, "changed");
            throw error;
          });
        }
      }

      let stopped: string | undefined;
      let did = 0;
      for (const a of actions) {
        if (ctx.signal.aborted) throw new ToolError("Interrupted.");
        try {
          await page.act(a);
          did++;
        } catch (error) {
          stopped = `Stopped at do[${did}] ${words(a)}: ${(error as Error).message}`;
          break;
        }
      }
      return answer(it, page, args, { did, stopped }, ctx);
    },
  };
}

async function answer(it: Open, page: Page, args: Args, ran: { did: number; stopped: string | undefined }, ctx: ToolContext): Promise<ToolOutput> {
  const misses: string[] = [];
  const met: string[] = [];
  if (!ran.stopped) {
    for (const [text, shown] of [[args.expect?.text, true], [args.expect?.gone, false]] as const) {
      if (!text) continue;
      if (await page.waitText(text, shown, EXPECT_MS)) met.push(`${shown ? "shows" : "no longer shows"} "${text}"`);
      else misses.push(shown ? `"${text}" did not appear within ${EXPECT_MS / 1000} s` : `"${text}" is still there after ${EXPECT_MS / 1000} s`);
    }
  }
  const [at, news, blocked, lines] = [await page.where(), page.news(), page.blocked(), await page.tree()];
  const errors = news.filter((p) => p.kind === "error");
  const failed = !ran.stopped && misses.length === 0 ? undefined : (ran.stopped ?? `Not as expected: ${misses.join("; ")}.`);

  const head = [
    failed,
    `${at.title ? `"${at.title}" ` : ""}at ${at.url}`,
    ran.did > 0 ? `${ran.did} action${ran.did === 1 ? "" : "s"} done.` : undefined,
    met.length > 0 ? `As expected: ${met.join(", ")}.` : undefined,
    errors.length === 0 ? "No errors in the console." : undefined,
    blocked.length > 0 ? `Not loaded, because these hosts are not allowed: ${blocked.join(", ")}. The user can add a host to sandbox.allowDomains; another server on this machine must be opened by itself first, which asks.` : undefined,
  ].filter(Boolean);

  const parts: string[] = [];
  if (errors.length > 0) parts.push(`Errors:\n${list(errors)}`);
  let images: ToolOutput["images"];
  if (args.show === "console") parts.push(`Console:\n${list(page.console) || "(nothing)"}`);
  else if (args.show === "network") parts.push(`Requests:\n${cut(page.requests.map((r) => `${r.method} ${page.shown(r.url).slice(0, 200)} ${r.error ?? r.status ?? "…"}`).join("\n"), LIST_CHARS) || "(none)"}`);
  else if (args.show === "picture") images = [await page.picture()];
  else if (args.show === "tree" || args.open || failed) parts.push(fitTree(lines, ctx));
  else {
    const before = new Set(it.lines);
    const now = new Set(lines);
    const added = lines.filter((l) => !before.has(l)).map((l) => `+ ${l}`);
    const removed = it.lines.filter((l) => !now.has(l)).map((l) => `- ${l.trim()}`);
    parts.push(added.length + removed.length === 0 ? "Nothing changed on the page." : added.length > lines.length * 0.7 ? fitTree(lines, ctx) : `Changed:\n${cut([...added, ...removed].join("\n"), TREE_CHARS)}`);
  }
  it.lines = lines;
  const body = parts.join("\n\n");
  return {
    content: `${head.join("\n")}${body ? `\n${wrapUntrusted(`page ${at.url}`, body)}` : ""}`,
    isError: failed !== undefined,
    ...(images ? { images } : {}),
    // What it proves, for the record of the turn: a look with no errors, or what went wrong.
    details: {
      url: at.url,
      title: at.title,
      errors: errors.length,
      actions: ran.did,
      ok: failed === undefined && errors.length === 0,
      local: !/^https?:/.test(at.url) || isLoopback(hostOf(new URL(at.url))),
      // An action that could not be done may only mean a wrong name; a look alone proves nothing.
      proves: errors.length > 0 || misses.length > 0 || met.length > 0,
    },
  };
}

function fitTree(lines: readonly string[], ctx: ToolContext): string {
  const text = lines.join("\n");
  return text ? ctx.state.spill.fit(text, TREE_CHARS, `page-${ctx.callId}`).text : "(the page is empty)";
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text);
const list = (all: readonly PageProblem[]) => cut([...new Set(all.map((p) => `[${p.kind}] ${p.text}`))].slice(-40).join("\n"), LIST_CHARS);
const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "").toLowerCase();

function titleOf(args: Args): string {
  const parts = [args.open ? `Open ${args.open}` : "", args.do?.length ? `${args.open ? "then " : ""}${args.do.slice(0, 4).map((a) => words(a)).join(", ")}${args.do.length > 4 ? ", …" : ""}` : "", !args.open && !args.do?.length ? (args.show ? `Show the page's ${args.show}` : "Look at the page") : ""];
  const text = parts.filter(Boolean).join(" ") + (args.width ? ` at ${args.width} wide` : "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function words(a: NonNullable<Args["do"]>[number]): string {
  return a.click !== undefined ? `click ${a.click}` : a.fill !== undefined ? `fill ${a.fill}` : a.press !== undefined ? `press ${a.press}` : `hover ${a.hover ?? ""}`;
}

function action(a: NonNullable<Args["do"]>[number], i: number): PageAction {
  if (a.click) return { click: a.click };
  if (a.fill) return { fill: a.fill, text: a.text ?? "" };
  if (a.press) return { press: a.press };
  if (a.hover) return { hover: a.hover };
  throw new ToolError(`do[${i}] needs click, fill, press or hover.`, undefined, "fix-arguments");
}

/** A web address, or a file of the project. */
function target(open: string, state: ToolSessionState): { url: URL } | { file: string } {
  const text = open.trim();
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new ToolError(`"${open}" is not a valid address.`, undefined, "fix-arguments");
    }
    if (url.username || url.password) throw new ToolError("Addresses with a user name or password are not opened.", undefined, "refused");
    return { url };
  }
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text)) return { url: new URL(`http://${text}`) };
  if (/^file:\/\/\//i.test(text)) return target(decodeURIComponent(text.slice(7)), state);
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[a-z]:[\\/]/i.test(text)) throw new ToolError(`Only http and https addresses and files of the project can be opened, not ${text.split(":")[0]}:`, undefined, "refused");
  const file = resolvePath(state.root, text);
  try {
    statSync(file);
  } catch {
    throw new ToolError(`${displayPath(state.root, file)} does not exist.`, undefined, "fix-arguments");
  }
  // Served from the project's folder, so nothing beside it can be shown.
  if (displayPath(state.root, file) === file) throw new ToolError(`${file} is outside the project.`, undefined, "refused");
  return { file };
}

function jobsToReach(state: ToolSessionState): string[] {
  return [...state.jobs.values()].flatMap((j) => (j.exitCode === undefined && j.reach ? [j.reach] : []));
}

const portOf = (url: URL) => Number(url.port) || (url.protocol === "https:" ? 443 : 80);

/**
 * Whether a server Fry started without a sandbox says that it listens there. Its words are enough:
 * a command that was allowed to run outside the sandbox can reach every address on this machine anyway.
 */
function announced(state: ToolSessionState, port: number): boolean {
  if (state.exec) return false;
  const said = new RegExp(`(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1?\\]|\\bport\\b)[^\\n]{0,12}?\\b${port}\\b`, "i");
  return [...state.jobs.values()].some((j) => j.exitCode === undefined && !j.reach && said.test(startOf(j.logPath)));
}

/** The beginning of a job's output, where a server says its address. */
function startOf(path: string): string {
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(64 * 1024);
      return buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0)).replace(/\x1b\[[0-9;]*m/g, "");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

async function ready(browser: string, state: ToolSessionState, ctx: ToolContext): Promise<Open> {
  const now = pages.get(state);
  if (now && (await now.page.then((p) => p.running, () => false))) return now;
  const host = state.services?.page;
  const access: PageAccess = {
    root: state.root,
    ports: now?.access.ports ?? new Set(),
    allowDomains: [...(host?.allowDomains ?? DEFAULT_ALLOW_DOMAINS), ...(host?.allowDomains.length === 0 ? [] : PAGE_HOSTS), ...(now?.access.allowDomains ?? [])],
    open: () => host?.open() === true,
    mayRead: (path) => host?.mayRead(path) ?? false,
    job: async (port) => {
      for (const socket of jobsToReach(state)) {
        const to = await reachJob(socket, port);
        if (to) return to;
      }
      return undefined;
    },
  };
  await now?.page.then((p) => p.close(), () => {});
  ctx.progress("Starting the browser for testing pages…\n");
  const it: Open = { page: Page.start(browser, access), access, sites: now?.sites ?? new Set(), lines: [], others: now?.others ?? new Map() };
  pages.set(state, it);
  it.page.catch(() => pages.delete(state));
  return it;
}

/** Whether any program on this machine listens there. Nothing is sent to it. */
async function answersHere(port: number): Promise<boolean> {
  const socket = await onThisMachine(port);
  socket?.destroy();
  return socket !== undefined;
}

/** What the page of a session looks like now; undefined when none is open. */
export async function pagePicture(state: ToolSessionState): Promise<{ data: string; mimeType: string; width: number; height: number } | undefined> {
  const page = await pages.get(state)?.page.catch(() => undefined);
  return page?.running ? page.picture() : undefined;
}

/** End the browser of a session, if it started one. */
export function closePage(state: ToolSessionState): void {
  void pages.get(state)?.page.then((p) => p.close(), () => {});
  pages.delete(state);
}

/** The page tool, when there is a browser for it. */
export function pageTools(): Tool<Args>[] {
  const file = findBrowser();
  return file ? [createPageTool(file)] : [];
}
