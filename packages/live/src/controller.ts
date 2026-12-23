import { homedir } from "node:os";
import { basename, dirname, isAbsolute } from "node:path";
import { ACCESS_TEXT, type AppAccess, accessFor } from "./access.js";
import { appBlackedOut, type Blackout, blackout as defaultBlackout, gateForDrop, gateForElement, gateForKeys, gateForText, titleBlackedOut } from "./gates.js";
import type { AppInfo, HelperApi, Rect, ShellWindow } from "./helper.js";
import type { Journal } from "./journal.js";
import { type Expect, everyStep, type Find, findText, gateByName, type LiveStep, matches, MAX_ROWS, menuPath, nearest, plainName, rowsOf, sameKind, stepText } from "./steps.js";
import { diffLines, type Element, formatTree, RefTable } from "./tree.js";

/** One step of a batch (Phase 8 §7.2). */
export type LiveAction = (
  | { do: "click"; ref: string }
  | { do: "set"; ref: string; text: string }
  | { do: "type"; ref?: string; text: string }
  | { do: "key"; keys: string }
  | { do: "toggle"; ref: string; on?: boolean }
  | { do: "select"; ref: string }
  | { do: "scroll"; ref: string }
  | { do: "read"; ref: string }
  | { do: "focus"; ref: string }
  | { do: "hover"; ref: string }
  | { do: "drag"; ref: string; to: string; side?: "before" | "after" }
  | { do: "click_at"; x: number; y: number; button?: "left" | "right" | "middle"; double?: boolean }
  | { do: "wait"; ms: number }
) & { expect?: Expectation };

/** What should be true after an action (§7.4), checked without the model. */
export interface Expectation {
  appears?: { role?: string; name: string };
  gone?: string;
  state?: { ref: string; has: string };
  text?: { ref: string; equals?: string; contains?: string };
}

export type LiveState = "live" | "paused" | "stopped";

export interface LiveStatus {
  state: LiveState;
  /** Why it is paused or stopped. */
  reason?: string;
  actions: number;
  apps: string[] | "all";
  /** The app Fry last acted on. */
  current?: string;
}

export interface ControllerOptions {
  /** App names the session may see and drive, or "all" (§10). */
  apps: string[] | "all";
  blackout?: Blackout;
  /** Most actions in this live session. */
  maxActions?: number;
  /** Start input (the portal dialog on a desktop) and keep its restore token. */
  restoreToken?: string;
  onRestoreToken?(token: string): void;
  /** Frames may be taken while a blacked-out app has a window open. */
  pixelsDespiteBlackout?: boolean;
  /** Called whenever the status changes, for the status line. */
  onStatus?(status: LiveStatus): void;
  /** The user took over: the caller interrupts the model call in flight. */
  onPause?(reason: string): void;
  /** Waits between focus tries; shortened in tests. */
  focusDelayMs?: number;
  /** How long an element is looked for that is not there yet; shortened in tests. */
  findMs?: number;
  /** How long the overlay shows the next step before it happens (§14.2); 150 ms by default. */
  previewMs?: number;
  /** "talk" from the overlay's menu or hotkey (§14.3). */
  onCommand?(command: string): void;
  /** An approval answered in the overlay's bar. */
  onAnswer?(id: string, decision: "allow" | "deny"): void;
  /**
   * Whether Fry is working now. The user's own keys and mouse take over only then: answering an
   * approval or typing the next request is not taking over (Phase 9 §5).
   */
  working?(): boolean;
  /** What the user allows for single apps (Phase 15 §9). */
  access?: Record<string, AppAccess>;
  /** Keeps what was done, step by step. */
  journal?: Journal;
  /** What the model should know about an app, said once with its first look. */
  card?(app: string, windows: string[]): string | undefined;
  /** Extra status for the overlay's bar, such as the session's cost. */
  extraStatus?(): { cost?: string; voice?: string };
}

export interface LookResult {
  app: string;
  text: string;
  image?: { data: string; mimeType: string; width: number; height: number };
}

export interface BatchResult {
  text: string;
  ok: boolean;
  done: number;
  /** What ended it early. */
  problem?: string;
}

/** How a batch is run. */
export interface BatchOptions {
  /** Asks the user at the moment a risky step is reached. Without it such a step ends the batch, unless its words said so before. */
  ask?(why: string): Promise<boolean>;
  /** Only an element with exactly the name that was asked for: nobody looks at what it came to (routines). */
  exact?: boolean;
}

/** One step that worked, in a form that finds its element again another day (Phase 15 §7). */
export interface DoneStep {
  app: string;
  /** Undefined for one that cannot be repeated without looking: a click at coordinates. */
  step?: LiveStep;
  /** An app was opened, by this name. */
  opened?: string;
  /** Something done with another tool, by its name. */
  other?: string;
  /** The step needs the user's yes each time. */
  gate?: string;
}

/** What a step changed, and how to take it back. */
interface Trace {
  app: string;
  text: string;
  /** The way back, or why there is none; neither when there is nothing to take back. */
  back?: { ref: string; key: string; now: string | boolean; was: string | boolean };
  none?: string;
}

const DEFAULT_MAX_ACTIONS = 300;
/** The longest a voice hold keeps the next action waiting (§14.3). */
const HOLD_MAX_MS = 15_000;
const MAX_WAIT_MS = 5000;
/** The longest `wait_for` waits. */
const MAX_WAIT_FOR_MS = 30_000;
/** How long a step looks for an element it names. */
const FIND_MS = 2500;
/** The same batch without any effect: from the second time the model is told, after the third it is refused. */
const TRIES = 3;
/** How long an expectation may take to come true. */
const EXPECT_WAIT_MS = 1500;

/** A failure in words for the model. */
export class LiveError extends Error {
  override name = "LiveError";
}

interface AppView {
  name: string;
  refs: RefTable;
  lines: string[];
  elements: Map<string, Element>;
  windows: { role: string; title: string; active: boolean }[];
  /** The model was told about this app. */
  told?: boolean;
}

const DIALOGS = /dialog|alert|chooser/;
/** Programs that show file dialogs for others. */
const FILE_HOSTS = /nautilus|portal/i;
const FILE_NAME = /^(file ?name|name|save as|enter (a )?name)\b/;

interface OpenWindow {
  app: string;
  title: string;
  role: string;
  active: boolean;
}

/** Windows that were not there before: dialogs of the app itself, and any that came to the front of another. */
function opened(before: OpenWindow[], now: OpenWindow[], app: string): OpenWindow[] {
  return now.filter((w) => (w.app === app ? DIALOGS.test(w.role) : w.active) && !before.some((b) => b.app === w.app && b.title === w.title));
}

const windowText = (w: OpenWindow, app: string) => `${w.app === app ? "" : `${w.app} `}${JSON.stringify(w.title)}`;

/** What one batch keeps while it runs. */
interface Run {
  app: string;
  v: AppView;
  /** A step was run whose target was not known before: from there on, each is judged as it comes. */
  dynamic: boolean;
  exact?: boolean;
  /** The window whose fields were filled. */
  filled?: string;
  /** Inside a step that is remembered as a whole. */
  quiet: number;
  gates?: string[] | undefined;
  trace: Trace[];
  pressed: string[];
  /** The windows that were open when it began. */
  before: OpenWindow[];
  signal?: AbortSignal;
  ask?(why: string): Promise<boolean>;
}

const focused = (v: AppView): Element | undefined => [...v.elements.values()].find((e) => e.states.includes("focused"));
const isOn = (e: Element): boolean => e.states.includes("checked") || e.states.includes("pressed");
const describeRef = (ref: string, elements: Map<string, Element>): string => {
  const el = elements.get(ref);
  return el ? (el.name ? `"${el.name}"` : el.role) : ref;
};

/** Steps that may open a dialog, and steps that do not look where they act. */
const mayOpen = (s: LiveStep): boolean => s.do === "click" || s.do === "key" || s.do === "select" || s.do === "toggle" || s.do === "click_at" || s.do === "drag" || (s.do === "type" && /\n$/.test(s.text ?? ""));
const blind = (s: LiveStep): boolean => !("find" in s && s.find) && !["menu", "file", "wait_for", "if", "each", "wait", "read"].includes(s.do);

/** An element in words that find it again: its name and role, and its place among those alike. */
export function describeElement(el: Element, all: Iterable<Element>): Find {
  const find: Find = { role: el.role, ...(el.name ? { name: el.name } : {}) };
  const alike = matches(all, find);
  const at = alike.findIndex((e) => e.ref === el.ref);
  return alike.length > 1 && at >= 0 ? { ...find, nth: at + 1 } : find;
}

function rowName(row: Element, v: AppView): string {
  if (row.name) return `"${row.name}"`;
  const named = [...v.elements.values()].find((e) => e.name && e.path.length > row.path.length && row.path.every((n, i) => e.path[i] === n) && (e.role === "label" || e.text === undefined));
  return named ? `"${named.name}"` : row.ref;
}

/** Why one step on a known element is asked about. */
function whyGated(app: string, a: LiveAction, target: Element | undefined, focus: Element | undefined, drop?: Element): string | undefined {
  if (a.do === "type" || a.do === "set") {
    const why = gateForText(a.text, a.do === "set" ? target : focus, app);
    if (why) return `${JSON.stringify(a.text.trim().slice(0, 80))} — ${why}`;
  }
  if (a.do === "key") {
    const why = gateForKeys(a.keys, focus, app);
    return why ? `${a.keys} — ${why}` : undefined;
  }
  if (a.do === "type" && /\n$/.test(a.text) && focus) {
    const why = gateForKeys("return", focus, app);
    if (why) return `Enter — ${why}`;
  }
  if (a.do === "click" || a.do === "toggle" || a.do === "select") {
    const why = target ? gateForElement(target, target.window) : undefined;
    if (why) return `${target!.role} "${target!.name}" — ${why}`;
  }
  if (a.do === "drag") return gateForDrop(drop ?? {}, app);
  if (a.do === "click_at") return `a click at ${a.x},${a.y} in the screen image — Fry cannot tell what is there`;
  return undefined;
}

/** Where things stand after a batch: usually the next question. */
function standing(v: AppView, filled?: string): string {
  // Fields of a form that nobody filled are easy to miss: the "To" of an answer.
  const fields = filled === undefined ? [] : [...v.elements.values()].filter((e) => e.editable && !e.password && e.window === filled && e.name && !/search|find|filter/i.test(e.name));
  const empty = fields.filter((e) => !e.text?.trim());
  const left = empty.length > 0 && empty.length < fields.length && empty.length <= 5 ? `left empty: ${empty.map((e) => `${e.ref} "${e.name}"`).join(", ")} (if what was asked needs it, this is not done yet)` : "";
  const f = focused(v);
  const open = v.windows.filter((w) => DIALOGS.test(w.role));
  return [left, open.length > 0 ? `open dialog${open.length === 1 ? "" : "s"}: ${open.map((w) => JSON.stringify(w.title)).join(", ")}` : "", f ? `the focus is in ${f.ref} ${f.role}${f.name ? ` "${f.name}"` : ""}` : ""].filter(Boolean).join("; ");
}

/** The lines of a look that have these words, each with what it is in. */
function found(v: AppView, words: string): string {
  const want = words.toLowerCase();
  const keep = new Set<number>();
  const depth = (l: string) => l.length - l.trimStart().length;
  for (const [i, line] of v.lines.entries()) {
    if (!line.toLowerCase().includes(want)) continue;
    keep.add(i);
    for (let d = depth(line), k = i - 1; k >= 0 && d > 0; k--) if (depth(v.lines[k]!) < d) {
      keep.add(k);
      d = depth(v.lines[k]!);
    }
  }
  if (keep.size === 0) return `${v.name}: nothing with "${words}" in what is shown (${v.elements.size} elements). Look without find, or scroll.`;
  const lines = [...keep].sort((a, b) => a - b).map((i) => v.lines[i]!);
  return lines.length > 120 ? `${lines.slice(0, 120).join("\n")}\n  … and ${lines.length - 120} more lines. Use a longer find.` : lines.join("\n");
}

/**
 * Fry Live's controller: what the model may see and do on the screen, on top of the helper. It
 * owns references, diffs, gates, expectations, the action budget and the takeover state.
 */
export class LiveController {
  private readonly views = new Map<string, AppView>();
  private readonly rules: Blackout;
  private status: LiveStatus;
  private inputStarted = false;
  private lastFrame: { width: number; height: number; screenWidth: number; screenHeight: number } | undefined;
  private readonly off: () => void;
  /** The overlay extension's version, when it is running (§14.2). */
  private shellVersion: string | undefined;
  private next: string[] = [];
  /** The macOS and Windows drivers know where things are on the screen and can raise apps (Phase 9, 10). */
  private placed = false;
  /** Takeover can be noticed on this desktop (§14.5); unknown until init. */
  takeoverAvailable = true;

  constructor(
    private readonly helper: HelperApi,
    private readonly opts: ControllerOptions,
  ) {
    this.rules = opts.blackout ?? defaultBlackout();
    this.status = { state: "live", actions: 0, apps: opts.apps };
    this.off = helper.onEvent((e) => {
      if (e.event === "user-input") {
        if (!this.shown_ && this.opts.working?.() !== false) this.pause("you used the mouse or keyboard");
      }
      else if (e.event === "input-ended") this.stop("screen sharing was stopped from the desktop");
      else if (e.event === "screen-locked") this.pause("the screen locked");
      else if (e.event === "exit") this.stop("the helper stopped");
      else if (e.event === "shell-command") {
        if (this.shown_) {
          if (e.command === "stop" || e.command === "dismiss") this.shown_.done();
        } else if (e.command === "pause") this.pause("paused from the bar");
        else if (e.command === "resume") void this.resume().catch(() => {});
        else if (e.command === "stop") this.stop("stopped from the bar");
        else this.opts.onCommand?.(e.command);
      } else if (e.event === "shell-answer") this.opts.onAnswer?.(e.id, e.decision);
    });
  }

  /** Ask the helper what this desktop offers: the overlay, takeover. */
  async init(opts: { waitForOverlayMs?: number } = {}): Promise<{ overlay: boolean; takeover: boolean }> {
    let hello = await this.helper.hello();
    // A session that has just started may not have loaded the extension yet.
    const until = Date.now() + (opts.waitForOverlayMs ?? 0);
    while (!hello.shell && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      hello = await this.helper.hello();
    }
    this.shellVersion = hello.shell;
    this.placed = hello.platform !== undefined;
    // Watched from the start: pressing through accessibility needs no input of Fry's own.
    await this.helper.watch(true).catch(() => undefined);
    this.takeoverAvailable = (await this.helper.takeover().catch(() => ({ available: true }))).available;
    this.pushStatus();
    return { overlay: this.shellVersion !== undefined, takeover: this.takeoverAvailable };
  }

  get overlay(): boolean {
    return this.shellVersion !== undefined;
  }

  /** Show an approval in the overlay's bar (§14.2). */
  ask(id: string, text: string): void {
    if (this.overlay) void this.helper.shell("Ask", [id, text]).catch(() => {});
  }

  answered(id: string): void {
    if (this.overlay) void this.helper.shell("Answered", [id]).catch(() => {});
  }

  private pushStatus(): void {
    if (!this.overlay) return;
    const s = this.status;
    const extra = this.opts.extraStatus?.() ?? {};
    void this.helper.shell("Status", [JSON.stringify({ state: this.shown_ ? "watching" : s.state, ...(s.current ? { app: s.current } : {}), actions: s.actions, next: this.next, ...extra })]).catch(() => {});
  }

  /** Mark the element the next step acts on, and wait a moment so a watcher sees it first. */
  private async preview(app: string, v: AppView, action: LiveStep, rest: string[]): Promise<void> {
    if (!this.overlay) return;
    this.next = rest;
    this.pushStatus();
    const marks: unknown[] = [];
    const ref = "ref" in action ? action.ref : undefined;
    const el = ref ? v.elements.get(ref) : undefined;
    const win = el && !this.placed ? await this.windowOf(app, el.window) : undefined;
    if (win) marks.push({ kind: "outline", window: win.id });
    if (el && this.placed) {
      const r = await this.helper.bounds({ app, path: el.path, role: el.role, name: el.name }).catch(() => undefined);
      const rect = (kind: string, [x, y, w, h]: Rect) => ({ kind, x, y, w, h });
      if (r?.windowScreen) marks.push(rect("outline", r.windowScreen));
      if (r?.screen && r.screen[2] > 0 && r.screen[3] > 0) marks.push({ ...rect("box", r.screen), text: rest[0] ?? "" });
    } else if (el && win) {
      const r = await this.helper.bounds({ app, path: el.path, role: el.role, name: el.name }).catch(() => ({ bounds: null }) as Awaited<ReturnType<HelperApi["bounds"]>>);
      const b = r.bounds;
      if (b && b[2] > 0 && b[3] > 0) {
        const [x, y] = screenOrigin(win, r.window);
        marks.push({ kind: "box", x: x + b[0], y: y + b[1], w: b[2], h: b[3], text: rest[0] ?? "" });
      }
    } else if (action.do === "click_at" && this.lastFrame) {
      const scale = this.lastFrame.screenWidth / this.lastFrame.width;
      marks.push({ kind: "ring", x: action.x * scale, y: action.y * scale, inFrame: true, text: rest[0] ?? "" });
    }
    await this.helper.shell("Show", [JSON.stringify(marks)]).catch(() => {});
    const ms = this.opts.previewMs ?? (this.placed ? 80 : 150);
    // Reading and waiting change nothing: there is nothing to stop.
    if (ms > 0 && action.do !== "read" && action.do !== "wait") await new Promise((r) => setTimeout(r, ms));
  }

  private windowCache: { at: number; windows: ShellWindow[]; pids: Map<string, number> } | undefined;

  /** The overlay's window for an app's window title (pids from the accessibility tree). */
  private async windowOf(app: string, title: string | undefined): Promise<ShellWindow | undefined> {
    if (!this.overlay) return undefined;
    if (!this.windowCache || Date.now() - this.windowCache.at > 1000) {
      const [wins, apps] = await Promise.all([this.helper.shell("Windows").catch(() => ({ windows: [] as ShellWindow[] })), this.helper.apps()]);
      this.windowCache = { at: Date.now(), windows: wins.windows, pids: new Map(apps.map((a) => [a.name, a.pid])) };
    }
    const pid = this.windowCache.pids.get(app);
    const mine = this.windowCache.windows.filter((w) => w.pid === pid);
    return mine.find((w) => w.title === title) ?? mine.find((w) => w.focused) ?? mine[0];
  }

  get state(): LiveStatus {
    return { ...this.status };
  }

  private setStatus(patch: Partial<LiveStatus>): void {
    this.status = { ...this.status, ...patch };
    if (patch.state === "live") delete this.status.reason;
    this.opts.onStatus?.(this.state);
    this.pushStatus();
  }

  private holds = new Set<symbol>();
  private held: { promise: Promise<void>; resolve: () => void; timer: NodeJS.Timeout } | undefined;

  /**
   * Hold the next action, without pausing: voice uses this the moment speech starts, before its
   * words are known (§14.3). The batch waits between steps until every hold is let go, the turn
   * is stopped, or HOLD_MAX_MS passes.
   */
  hold(): () => void {
    const key = Symbol("hold");
    this.holds.add(key);
    if (!this.held) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      const timer = setTimeout(() => this.releaseAll(), HOLD_MAX_MS);
      timer.unref?.();
      this.held = { promise, resolve, timer };
    }
    return () => {
      if (this.holds.delete(key) && this.holds.size === 0) this.releaseAll();
    };
  }

  get isHeld(): boolean {
    return this.held !== undefined;
  }

  private releaseAll(): void {
    this.holds.clear();
    const h = this.held;
    this.held = undefined;
    if (h) {
      clearTimeout(h.timer);
      h.resolve();
    }
  }

  private async whileHeld(signal?: AbortSignal): Promise<void> {
    while (this.held && !signal?.aborted) {
      const h = this.held;
      await new Promise<void>((resolve) => {
        const done = () => {
          signal?.removeEventListener("abort", done);
          resolve();
        };
        signal?.addEventListener("abort", done, { once: true });
        void h.promise.then(done);
      });
    }
  }

  pause(reason: string): void {
    if (this.status.state !== "live") return;
    this.setStatus({ state: "paused", reason });
    this.opts.onPause?.(reason);
  }

  async resume(): Promise<void> {
    if (this.status.state === "stopped") throw new LiveError(`The live session has ended (${this.status.reason ?? "stopped"}).`);
    if (this.inputStarted) await this.helper.watch(true);
    this.setStatus({ state: "live" });
  }

  stop(reason = "stopped"): void {
    this.releaseAll();
    if (this.status.state === "stopped") return;
    this.setStatus({ state: "stopped", reason });
  }

  async close(): Promise<void> {
    this.stop();
    if (this.overlay) await this.helper.shell("Clear").catch(() => {});
    this.off();
    await this.helper.stop();
  }

  /** A new request from the user: the action limit starts again (the assistant's session never ends). */
  newTask(): void {
    this.newRequest();
    this.setStatus({ actions: 0 });
  }

  /** The user said something new: what was done for it is counted from here. */
  newRequest(): void {
    // "Remember how to do that" is a request too, and means the one before.
    if (this.done_.length > 0) this.before_ = this.done_;
    this.done_ = [];
    this.idle.clear();
    this.idleRow = 0;
    this.unseen.clear();
  }

  /** Something was done for this request with another tool, so its steps here are not all of it. */
  otherStep(tool: string): void {
    this.done_.push({ app: "", other: tool });
  }

  setApps(apps: string[] | "all"): void {
    this.opts.apps = apps;
    this.setStatus({ apps });
  }

  /** Start input once: on a desktop this is the portal's dialog. */
  async ensureInput(): Promise<void> {
    if (this.inputStarted) return;
    const res = await this.helper.startInput(this.opts.restoreToken);
    if (res.restoreToken) this.opts.onRestoreToken?.(res.restoreToken);
    this.inputStarted = true;
  }

  private live(): void {
    if (this.shown_) throw new LiveError("The user is showing you how something is done. Do nothing until they are finished.");
    if (this.status.state === "paused") throw new LiveError(`Paused: ${this.status.reason}. Wait for the user to say go on.`);
    if (this.status.state === "stopped") throw new LiveError(`The live session has ended (${this.status.reason ?? "stopped"}).`);
  }

  allowed(app: AppInfo | string): boolean {
    const name = typeof app === "string" ? app : app.name;
    if (this.hidden(app)) return false;
    if (this.opts.apps === "all") return true;
    const titles = typeof app === "string" ? [] : app.windows.map((w) => w.title.toLowerCase());
    const low = name.toLowerCase();
    const id = typeof app === "string" ? undefined : app.id?.toLowerCase();
    return this.opts.apps.some((a) => {
      const want = a.toLowerCase();
      return low === want || low.includes(want) || id === want || titles.some((t) => t.includes(want));
    });
  }

  /** What the user allows Fry to do with an app. */
  access(app: string): AppAccess {
    return accessFor(app, this.opts.access);
  }

  /** Change it for this session. Password managers stay closed whatever is set. */
  setAccess(app: string, access: AppAccess): void {
    this.opts.access = { ...Object.fromEntries(Object.entries(this.opts.access ?? {}).filter(([n]) => n.toLowerCase() !== app.toLowerCase())), [app]: access };
  }

  /** What was set for single apps, in words. */
  get accessList(): string[] {
    return Object.entries(this.opts.access ?? {}).map(([app, a]) => `${app}: ${ACCESS_TEXT[a] ?? a}`);
  }

  /** Blacked out by name, or on macOS by bundle id, since app names there are translated. */
  private hidden(app: AppInfo | string): boolean {
    if (this.access(typeof app === "string" ? app : app.name) === "never") return true;
    return typeof app === "string" ? appBlackedOut(this.rules, app) : appBlackedOut(this.rules, app.name, app.id);
  }

  /** Running apps, with what this session may do with each. */
  async apps(): Promise<string> {
    const apps = (await this.helper.apps()).filter((a) => a.name !== "gnome-shell" && a.windows.length > 0);
    if (apps.length === 0) return "No apps with windows are running.";
    return apps
      .map((a) => {
        if (this.hidden(a)) return `${a.name} (blacked out: never read)`;
        const wins = a.windows.filter((w) => !titleBlackedOut(this.rules, w.title)).map((w) => `"${w.title}"${w.active ? " [active]" : ""}`);
        return `${a.name}${this.allowed(a) ? "" : " (not allowed in this session)"}: ${wins.join(", ") || "no windows"}`;
      })
      .join("\n");
  }

  /** The app's real name, if this session may use it. */
  private async resolveApp(app: string): Promise<string> {
    const apps = await this.helper.apps();
    const want = app.toLowerCase();
    const found = apps.find((a) => a.name.toLowerCase() === want) ?? apps.find((a) => a.windows.some((w) => w.title.toLowerCase() === want)) ?? apps.find((a) => a.name.toLowerCase().includes(want) || a.windows.some((w) => w.title.toLowerCase().includes(want)));
    if (!found) throw new LiveError(`No running app is called "${app}". live_apps lists them; open one with live_apps open.`);
    if (this.hidden(found)) throw new LiveError(`${found.name} is ${this.closedText(found)}.`);
    if (!this.allowed(found)) throw new LiveError(`${found.name} is not allowed in this live session. Ask the user to add it with /live apps.`);
    return found.name;
  }

  private closedText(app: AppInfo | string): string {
    const name = typeof app === "string" ? app : app.name;
    return this.access(name) === "never" ? `closed to Fry. The user can open it with /live apps ${name}=risky; do not try another way in` : "blacked out: Fry never reads it";
  }

  private view(name: string): AppView {
    let v = this.views.get(name);
    if (!v) {
      v = { name, refs: new RefTable(), lines: [], elements: new Map(), windows: [] };
      this.views.set(name, v);
    }
    return v;
  }

  /** Read the app again, and keep it as what is known of it. */
  private async refresh(name: string): Promise<AppView> {
    return Object.assign(this.view(name), await this.read(name));
  }

  private async read(name: string): Promise<Pick<AppView, "lines" | "elements" | "windows">> {
    const tree = await this.helper.tree(name);
    const v = this.view(name);
    const f = formatTree(tree, v.refs, { hideWindow: (t) => titleBlackedOut(this.rules, t), gated: (el) => gateForElement(el, el.window) !== undefined });
    return { lines: f.lines, elements: f.elements, windows: f.windows };
  }

  private shown_: { done(): void } | undefined;

  /**
   * The user shows Fry how something is done (Phase 15 §7): their own input is then no taking
   * over, and Fry does nothing itself. `done`: they chose Done in Fry's mark. Returns whether
   * shortcuts are seen, too.
   */
  async beginShown(done: () => void): Promise<boolean> {
    // Paused because the user is at the computer: that is what this is for.
    if (this.status.state === "paused") await this.resume();
    this.live();
    if (!this.helper.record) throw new LiveError("Fry cannot watch what you do on this desktop.");
    this.shown_ = { done };
    try {
      const { keys } = await this.helper.record(true);
      if (this.overlay) await this.helper.shell("Status", [JSON.stringify({ state: "watching" })]).catch(() => {});
      return keys;
    } catch (error) {
      this.shown_ = undefined;
      throw error;
    }
  }

  async endShown(): Promise<void> {
    if (!this.shown_) return;
    await this.helper.record?.(false).catch(() => {});
    this.shown_ = undefined;
    this.pushStatus();
  }

  /** An app as it is now, by its exact name; undefined for one this session may not see. */
  async peek(app: string): Promise<{ elements: ReadonlyMap<string, Element>; windows: readonly { role: string; title: string }[] } | undefined> {
    const info = (await this.helper.apps()).find((a) => a.name === app);
    if (!info || this.hidden(info) || this.access(app) === "never" || !this.allowed(info)) return undefined;
    const now = await this.read(app);
    Object.assign(this.view(app), now);
    return { elements: new Map(now.elements), windows: now.windows };
  }

  /** Whether a window with this title is never read. */
  hiddenTitle(title: string): boolean {
    return titleBlackedOut(this.rules, title);
  }

  /** Look at an app: its tree, or what changed since the last look, and optionally a frame. */
  async look(app: string, opts: { since?: "last"; find?: string; pixels?: boolean | "grid"; imagesAllowed?: boolean } = {}): Promise<LookResult> {
    this.live();
    const name = await this.resolveApp(app);
    const v = this.view(name);
    const before = v.lines;
    const now = await this.refresh(name);
    this.setStatus({ current: name });
    let text: string;
    if (opts.find) text = found(now, opts.find);
    else if (opts.since === "last" && before.length > 0) {
      const diff = diffLines(before, now.lines);
      text = diff.length === 0 ? `${name}: no change since the last look.` : `${name}, changes since the last look:\n${diff.join("\n")}`;
    } else text = now.lines.join("\n");
    if (!v.told) {
      v.told = true;
      const card = this.opts.card?.(name, now.windows.map((w) => w.title));
      if (card) text += `\n\n[Fry knows about this app]\n${card}`;
    }
    if (!opts.pixels) return { app: name, text };
    const image = await this.frame(name, opts.imagesAllowed !== false, opts.pixels === "grid");
    const grid = opts.pixels === "grid" ? " A grid is drawn every 100 px, labelled x,y." : "";
    return { app: name, text: `${text}\n\nScreen image: ${image.width}×${image.height}; click_at takes coordinates in it.${grid}${image.painted ? ` ${image.painted} blacked-out ${this.placed ? "app or window" : "window"}${image.painted === 1 ? " is" : "s are"} ${this.placed ? "left out" : "painted out"}.` : ""}`, image };
  }

  private async frame(app: string, imagesAllowed: boolean, grid = false): Promise<NonNullable<LookResult["image"]> & { painted: number }> {
    if (!imagesAllowed) throw new LiveError("This model cannot see images. Work from the tree, or switch to a model that reads images.");
    const paint: number[][] = [];
    const hidePids: number[] = [];
    if (!this.opts.pixelsDespiteBlackout) {
      const apps = await this.helper.apps();
      const hidden = apps.filter((a) => (this.hidden(a) && a.windows.length > 0) || a.windows.some((w) => titleBlackedOut(this.rules, w.title)));
      if (this.placed) {
        // The driver leaves an app's windows out of the image itself, wherever they are; a window
        // hidden by its title is painted out.
        for (const a of hidden) {
          if (this.hidden(a)) hidePids.push(a.pid);
          else for (const w of a.windows) {
            if (!titleBlackedOut(this.rules, w.title) || w.minimized) continue;
            if (!w.frame) throw new LiveError("A window matching a blackout rule is open, so Fry takes no screen image. Work from the tree, or ask the user to close it.");
            paint.push([...w.frame]);
          }
        }
      } else if (hidden.length > 0) {
        // With the overlay, Fry knows where those windows are and paints them out (§14.5).
        const wins = this.overlay ? (await this.helper.shell("Windows").catch(() => ({ windows: [] as ShellWindow[] }))).windows : [];
        for (const a of hidden) {
          const whole = this.hidden(a);
          const theirs = wins.filter((w) => w.pid === a.pid && !w.minimized && (whole || titleBlackedOut(this.rules, w.title)));
          const expected = whole ? a.windows.length : a.windows.filter((w) => titleBlackedOut(this.rules, w.title)).length;
          if (theirs.length < expected) {
            throw new LiveError(`A blacked-out window is open (${whole ? a.name : "a window matching a blackout rule"}), so Fry takes no screen image. Work from the tree, or ask the user to close it.`);
          }
          for (const w of theirs) paint.push([...w.buffer]);
        }
      }
    }
    await this.ensureInput();
    const f = await this.helper.frame(1280, { ...(this.placed ? { app } : {}), ...(paint.length > 0 ? { paint } : {}), ...(hidePids.length > 0 ? { hidePids } : {}), ...(grid ? { grid: true } : {}) });
    this.lastFrame = { width: f.width, height: f.height, screenWidth: f.screenWidth, screenHeight: f.screenHeight };
    return { data: f.png, mimeType: "image/png", width: f.width, height: f.height, painted: paint.length + hidePids.length };
  }

  /** The element behind a reference, from the latest look at the app. */
  element(app: string, ref: string): Element | undefined {
    return this.viewFor(app)?.elements.get(ref);
  }

  private viewFor(app: string): AppView | undefined {
    const want = app.toLowerCase();
    return [...this.views.values()].find((v) => v.name.toLowerCase() === want) ?? [...this.views.values()].find((v) => v.name.toLowerCase().includes(want));
  }

  /** Why a batch needs the user's approval whatever the mode, or undefined (§10). */
  gate(app: string, steps: readonly LiveStep[]): string | undefined {
    const v = this.viewFor(app);
    let focus = v ? focused(v) : undefined;
    for (const a of everyStep(steps)) {
      const named = gateByName(a);
      if (named) return `${app}: ${named}`;
      if (a.do === "drag") {
        const to = typeof a.to === "object" ? a.to : v?.elements.get(a.to);
        const why = gateForDrop(to ?? {}, app);
        if (why) return `${app}: ${why}`;
        continue;
      }
      if ("find" in a && a.find) {
        const el = { role: a.find.role ?? "text", name: a.find.name ?? "" };
        const text = a.do === "set" || a.do === "type" ? a.text : undefined;
        const why = text !== undefined ? gateForText(text, el, app) : undefined;
        if (why) return `${app}: ${JSON.stringify(text!.trim().slice(0, 80))} — ${why}`;
        continue;
      }
      if (a.do === "menu" || a.do === "file" || a.do === "wait_for" || a.do === "each" || a.do === "if") continue;
      const step = a as LiveAction;
      const target = "ref" in step && step.ref ? v?.elements.get(step.ref) : undefined;
      // What an earlier step of the batch puts the cursor in is where a later one types.
      if (target && (step.do === "focus" || step.do === "click" || step.do === "set") && /text|entry|terminal|document/.test(target.role)) focus = target;
      const why = whyGated(app, step, target, focus);
      if (why) return `${app}: ${why}`;
    }
    return this.always(app, steps);
  }

  /** Why every batch in this app is asked about, whatever is in it. */
  private always(app: string, steps: readonly LiveStep[]): string | undefined {
    if (!steps.some((a) => a.do !== "wait" && a.do !== "wait_for" && a.do !== "read")) return undefined;
    const count = `${app}: ${steps.length} step${steps.length === 1 ? "" : "s"}`;
    if (this.access(this.viewFor(app)?.name ?? app) === "everything") return `${count} — you want to be asked about everything in this app`;
    // Without takeover, moving the mouse would not stop Fry: it asks before every batch (§14.5).
    if (!this.takeoverAvailable) return `${count} — this desktop does not tell Fry when you take over, so it asks before each batch`;
    return undefined;
  }

  /** What was pressed without anything to see for it: once more is refused the first time, as it may have been done. */
  private readonly unseen = new Map<string, "once" | "warned">();
  private get findMs(): number {
    return this.opts.findMs ?? FIND_MS;
  }
  /** Batches that changed nothing, by what was in them. */
  private readonly idle = new Map<string, number>();
  private idleRow = 0;
  private last: Trace[] = [];
  private done_: DoneStep[] = [];
  private before_: DoneStep[] = [];
  private doing_: string | undefined;

  /** What was done for the last request that did anything, to make a routine of. */
  get doneSteps(): readonly DoneStep[] {
    return this.done_.length > 0 ? this.done_ : this.before_;
  }

  /** Whether an app has a window, by its exact name. */
  async isOpen(app: string): Promise<boolean> {
    return (await this.helper.apps()).some((a) => a.name.toLowerCase() === app.toLowerCase() && a.windows.length > 0);
  }

  /** The step it is on, in words. */
  get doing(): string | undefined {
    return this.doing_;
  }

  /** Run a batch: each action, a wait for the app to settle, and its expectation. */
  async act(app: string, steps: readonly LiveStep[], signal?: AbortSignal, opts: BatchOptions = {}): Promise<BatchResult> {
    this.live();
    const name = await this.resolveApp(app);
    if (this.access(name) === "look" && steps.some((s) => s.do !== "read" && s.do !== "wait" && s.do !== "wait_for")) throw new LiveError(`The user lets Fry only look at ${name}, not use it. They can change that with /live apps ${name}=risky.`);
    const locked = await this.helper.locked();
    if (locked.locked) throw new LiveError("The screen is locked, so Fry does nothing. Ask the user to unlock it.");
    this.budget(steps.length);
    const same = `${name} ${JSON.stringify(steps)}`;
    if ((this.idle.get(same) ?? 0) >= TRIES) throw new LiveError(`These same steps were tried ${TRIES} times without any effect, so they are not run again. Take another way: a menu, a key combination, a command, a look with pixels, or ask the user.`);
    const v = this.view(name);
    if (v.lines.length === 0) await this.refresh(name);
    if (opts.ask) {
      const why = this.always(name, steps);
      if (why && !(await opts.ask(why))) throw new LiveError("The user said no.");
    }
    const start = v.lines;
    const log: string[] = [];
    const run: Run = { app: name, v, dynamic: false, quiet: 0, trace: [], pressed: [], before: await this.windows(), ...(signal ? { signal } : {}), ...(opts.ask ? { ask: opts.ask } : {}), ...(opts.exact ? { exact: true } : {}) };
    let problem: string | undefined;
    const { before } = run;
    let ok = true;
    let done = 0;
    for (const [i, step] of steps.entries()) {
      if (i > 0) await this.whileHeld(signal);
      const stop = this.stopped(signal);
      if (stop) {
        log.push(`${i + 1}. not run: ${stop}`);
        ok = false;
        break;
      }
      try {
        const words = (s: LiveStep) => stepText(s, (r) => describeRef(r, v.elements)) ?? describeAction(s as LiveAction, v.elements);
        this.doing_ = words(step);
        await this.preview(name, v, step, steps.slice(i).map(words));
        const late = this.stopped(signal);
        if (late) {
          log.push(`${i + 1}. not run: ${late}`);
          ok = false;
          break;
        }
        const summary = await this.step(run, step);
        done++;
        const miss = step.expect ? await this.expected(name, step.expect) : undefined;
        if (miss) {
          problem = `expected ${miss}, which is not so`;
          log.push(`${i + 1}. ${summary}; ${problem}`);
          ok = false;
          break;
        }
        log.push(`${i + 1}. ${summary}`);
        // Nobody expected a dialog: what follows was meant for the window behind it.
        const next = steps[i + 1];
        if (next && !step.expect?.appears && mayOpen(step) && blind(next)) {
          const fresh = opened(before, await this.windows(), name);
          if (fresh.length > 0) {
            problem = `a window opened that was not expected: ${fresh.map((w) => windowText(w, name)).join(", ")}`;
            log.push(`${i + 2}. not run: a window opened that this batch did not expect: ${fresh.map((w) => windowText(w, name)).join(", ")}. (A step that is meant to open one says so with expect.appears; "file" fills a dialog that asks for a file.)`);
            ok = false;
            break;
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        problem = message;
        log.push(`${i + 1}. failed: ${message}`);
        this.opts.journal?.add({ app: name, do: step.do, failed: message });
        ok = false;
        break;
      }
    }
    this.doing_ = undefined;
    if (run.trace.length > 0) this.last = run.trace;
    if (this.overlay) {
      this.next = [];
      this.pushStatus();
      await this.helper.shell("Show", ["[]"]).catch(() => {});
    }
    const after = await this.refresh(name).catch(() => undefined);
    let changes = "";
    if (after) {
      const diff = diffLines(start, after.lines);
      changes = diff.length === 0 ? "\nNo change in the app." : `\nChanges in ${name}:\n${diff.join("\n")}`;
      const others = opened(before, await this.windows(), name).filter((w) => w.app !== name);
      const now = [...others.map((w) => `a window of another app opened: ${windowText(w, name)}. Look at it by that app's name${FILE_HOSTS.test(w.app) ? ', or give it a path with "file"' : ""}`), standing(after, run.filled)].filter(Boolean).join("; ");
      if (now) changes += `\nNow: ${now}`;
      if (diff.length === 0 && others.length === 0) for (const p of run.pressed) this.unseen.set(p, this.unseen.get(p) ?? "once");
      if (diff.length > 0 || others.length > 0) {
        this.idle.clear();
        this.idleRow = 0;
      } else if (done > 0 && steps.some((s) => s.do !== "read" && s.do !== "wait" && s.do !== "wait_for" && s.do !== "scroll")) {
        const times = (this.idle.get(same) ?? 0) + 1;
        this.idle.set(same, times);
        this.idleRow++;
        if (times === 2) changes += "\nThis has been tried twice now without any effect. Do not repeat it: take another way.";
        else if (this.idleRow === TRIES) changes += "\nThree batches in a row changed nothing. Look with pixels, take another way, or ask the user.";
      }
    }
    const head = ok ? `Done ${done} of ${steps.length} in ${name}.` : `Stopped after ${done} of ${steps.length} in ${name}.`;
    return { ok, done, ...(problem ? { problem } : {}), text: `${head}\n${log.join("\n")}${changes}` };
  }

  private budget(more: number): void {
    const max = this.opts.maxActions ?? DEFAULT_MAX_ACTIONS;
    if (this.status.actions + more > max) throw new LiveError(`This live session has used ${this.status.actions} of its ${max} actions. Ask the user before going on.`);
  }

  /** Why nothing more is done now, if that is so. */
  private stopped(signal?: AbortSignal): string | undefined {
    if (signal?.aborted) return "interrupted";
    return this.status.state === "live" ? undefined : `paused, ${this.status.reason}`;
  }

  /** The windows that are open and may be known about. Asking for them is much quicker than reading an app. */
  private async windows(): Promise<OpenWindow[]> {
    const apps = await this.helper.apps().catch(() => []);
    return apps.filter((a) => a.name !== "gnome-shell" && !this.hidden(a)).flatMap((a) => a.windows.filter((w) => !titleBlackedOut(this.rules, w.title)).map((w) => ({ app: a.name, title: w.title, role: w.role, active: w.active })));
  }

  /** The app and window of an open dialog that asks for a file. On Linux it often belongs to the desktop's own file manager. */
  private async fileDialog(app: string): Promise<OpenWindow | undefined> {
    const until = Date.now() + this.findMs;
    for (;;) {
      const all = await this.windows();
      const asks = /\b(save|open|export|import|choose|select|file|folder|attach|upload)\b/i;
      const hit = all.find((w) => w.app === app && (w.role === "file chooser" || (DIALOGS.test(w.role) && asks.test(w.title)))) ?? all.find((w) => w.app !== app && FILE_HOSTS.test(w.app) && w.active && asks.test(w.title));
      if (hit) return hit;
      // Windows and macOS put some of these inside the app's own window, without a title.
      const own = [...(await this.refresh(app)).elements.values()];
      if (own.some((e) => e.editable && FILE_NAME.test(plainName(e.name)))) return { app, title: "", role: "dialog", active: true };
      if (Date.now() >= until) return undefined;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  /** Fill the system's dialog for opening or saving a file, and confirm it. */
  private async file(run: Run, path: string): Promise<string> {
    const full = path.startsWith("~") ? homedir() + path.slice(1) : path;
    if (!isAbsolute(full)) throw new LiveError("file needs a full path, such as ~/Documents/report.pdf.");
    const dialog = await this.fileDialog(run.app);
    if (!dialog) throw new LiveError("No dialog that asks for a file is open. Open it first, for example with the menu or ctrl+s.");
    if (this.access(dialog.app) !== "risky" && dialog.app !== run.app) throw new LiveError(`The dialog belongs to ${dialog.app}, which the user has not opened to Fry.`);
    return this.whole(run, { do: "file", path }, async () => {
      const at: Run = { ...run, app: dialog.app, v: this.view(dialog.app), dynamic: true };
      const fields = async () => [...(await this.refresh(at.app)).elements.values()].filter((e) => e.editable && !e.password);
      const named = (await fields()).find((e) => FILE_NAME.test(plainName(e.name)));
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const key = (keys: string) => this.one(at, { do: "key", keys }, false);
      const folder = async (to: string, open: string) => {
        await key(open);
        await wait(250);
        const field = (await fields()).find((e) => e.states.includes("focused") && e.ref !== named?.ref);
        if (field) await this.one(at, { do: "set", ref: field.ref, text: to }, false);
        else await this.one(at, { do: "type", text: to }, false);
        await key("Return");
        await wait(500);
      };
      if (process.platform === "darwin") {
        if (named) await this.one(at, { do: "set", ref: named.ref, text: basename(full) }, false);
        await folder(named ? dirname(full) : full, "cmd+shift+g");
      } else if (process.platform === "win32" || !FILE_HOSTS.test(at.app)) {
        if (!named) throw new LiveError(`The dialog has no field for a name that Fry can see. Look at ${at.app}.`);
        await this.one(at, { do: "set", ref: named.ref, text: full }, false);
      } else {
        // The name first: once the folder is changed, its field is a button.
        if (named) await this.one(at, { do: "set", ref: named.ref, text: basename(full) }, false);
        await folder(named ? dirname(full) : full, "ctrl+l");
      }
      const open = async () => (await this.windows()).some((w) => w.app === dialog.app && w.title === dialog.title && (dialog.title !== "" || w.role === dialog.role));
      if (dialog.title === "" || (await open())) {
        const ok = [...(await this.refresh(at.app)).elements.values()].find((e) => sameKind(e.role, "button") && /^(save|open|select|choose|export|ok|attach|upload)$/.test(plainName(e.name)) && (dialog.app !== run.app || dialog.title === "" || e.window === dialog.title));
        if (!ok) throw new LiveError(`The path is filled in, but Fry sees no button to confirm it. Look at ${at.app}.`);
        await this.one(at, { do: "click", ref: ok.ref }, false);
      }
      const until = Date.now() + 3000;
      while (dialog.title !== "" && (await open())) {
        const more = (await this.refresh(at.app)).windows.filter((w) => w.title !== dialog.title && DIALOGS.test(w.role));
        if (more.length > 0 || Date.now() > until) throw new LiveError(`The path is filled in, but the dialog is still open${more.length > 0 ? ` and asks something: ${more.map((w) => JSON.stringify(w.title)).join(", ")}` : ""}. A file with this name may be there already. Look at ${at.app}.`);
        await wait(150);
      }
      return `chose the file ${full}`;
    });
  }

  /** Some apps update a moment later: check again for a while before calling an expectation unmet. */
  private async expected(name: string, expect: Expectation): Promise<string | undefined> {
    const until = Date.now() + EXPECT_WAIT_MS;
    for (;;) {
      const miss = unmet(expect, (await this.refresh(name)).elements);
      if (!miss || Date.now() >= until) return miss;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** One step of a batch, whatever it takes. Returns what was done, in words. */
  private async step(run: Run, step: LiveStep, within?: Element): Promise<string> {
    if (step.do === "drag") {
      const from = step.find ? await this.locate(run, step.find, within) : this.element$(run.v, (step.ref as string) === "row" && within ? within.ref : (step.ref ?? ""));
      const to = typeof step.to === "object" ? await this.locate(run, step.to) : this.element$(run.v, step.to);
      return this.one(run, { do: "drag", ref: from.ref, to: to.ref, ...(step.side ? { side: step.side } : {}) }, false);
    }
    if ("find" in step && step.find && step.do !== "each") {
      if ((step.do === "set" || step.do === "type") && typeof step.text !== "string") throw new LiveError(`${step.do} needs a text.`);
      const el = await this.locate(run, step.find, within);
      const { find, ...rest } = step;
      const said = gateByName(step) !== undefined && plainName(el.name) === plainName(find.name ?? "");
      return this.one(run, { ...rest, ref: el.ref } as LiveAction, said);
    }
    switch (step.do) {
      case "menu":
        return this.menu(run, step.path);
      case "file":
        return this.file(run, step.path);
      case "wait_for":
        return this.waitFor(run, step);
      case "if": {
        const there = await this.look$(run, step.appears, 400);
        if (there.length === 0 && (await this.windowsLike(run, run.v, step.appears)).length === 0) return `there is no ${findText(step.appears)}: skipped`;
        const did: string[] = [];
        await this.whole(run, step, async () => {
          for (const s of step.steps) did.push(await this.inner(run, s, within));
        });
        return `there is ${findText(step.appears)}: ${did.join("; ")}`;
      }
      case "each":
        return this.each(run, step);
      default: {
        if (within && "ref" in step && (step.ref as string) === "row") return this.one(run, { ...step, ref: within.ref } as LiveAction, false);
        return this.one(run, step as LiveAction, false);
      }
    }
  }

  /** A step inside another: it stops for the same reasons as one of its own. */
  private async inner(run: Run, step: LiveStep, within?: Element): Promise<string> {
    await this.whileHeld(run.signal);
    const stop = this.stopped(run.signal);
    if (stop) throw new LiveError(`stopped: ${stop}`);
    const said = await this.step(run, step, within);
    const miss = step.expect ? await this.expected(run.app, step.expect) : undefined;
    if (miss) throw new LiveError(`${said}; expected ${miss}, which is not so`);
    return said;
  }

  /** Remember a step as a whole, not what it came to this time. */
  private async whole<T>(run: Run, step: LiveStep, does: () => Promise<T>): Promise<T> {
    const gates: string[] = [];
    const before = run.gates;
    run.gates = gates;
    run.quiet++;
    try {
      const out = await does();
      if (run.quiet === 1) this.done_.push({ app: run.app, step: this.lasting(run.v, step), ...(gates[0] ? { gate: gates[0] } : {}) });
      return out;
    } finally {
      run.quiet--;
      run.gates = before;
    }
  }

  /** The step with elements by name in place of references, which are only good for this session. */
  private lasting(v: AppView, step: LiveStep): LiveStep {
    const { expect, ...rest } = step as LiveStep & { ref?: string };
    // What was expected of references cannot be asked again.
    const kept = expect?.appears ? { expect: { appears: expect.appears } } : {};
    const el = rest.ref && rest.ref !== "row" ? v.elements.get(rest.ref) : undefined;
    const steps = "steps" in rest && Array.isArray(rest.steps) ? { steps: rest.steps.map((s) => this.lasting(v, s)) } : {};
    if (!el) return { ...rest, ...steps, ...kept } as LiveStep;
    const { ref: _ref, ...more } = rest as typeof rest & { to?: unknown };
    const target = typeof more.to === "string" ? v.elements.get(more.to) : undefined;
    return { ...more, ...(target ? { to: describeElement(target, v.elements.values()) } : {}), ...steps, find: describeElement(el, v.elements.values()), ...kept } as unknown as LiveStep;
  }

  /** Elements that fit, looked for until there are some or the time is up. */
  private async look$(run: Run, find: Find, ms: number, within?: Element): Promise<Element[]> {
    run.dynamic = true;
    const until = Date.now() + ms;
    for (;;) {
      const v = await this.refresh(run.app);
      const pool = within ? [...v.elements.values()].filter((e) => e.ref === within.ref || (e.path.length > within.path.length && within.path.every((n, i) => e.path[i] === n))) : v.elements.values();
      const like = matches(pool, find);
      const hits = run.exact && find.name !== undefined ? like.filter((e) => plainName(e.name || e.text || "") === plainName(find.name!)) : like;
      if (hits.length > 0 || Date.now() >= until || this.stopped(run.signal)) return hits;
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  private async locate(run: Run, find: Find, within?: Element): Promise<Element> {
    if (find.name === undefined && find.role === undefined) throw new LiveError("find needs a name or a role.");
    const hits = await this.look$(run, find, this.findMs, within);
    if (hits.length === 1) return hits[0]!;
    if (hits.length === 0) {
      const near = nearest(run.v.elements.values(), find);
      throw new LiveError(`There is no ${findText(find)} ${within ? "in this row" : `in ${run.app}`}.${near.length > 0 ? ` Close to it: ${near.join(", ")}.` : ""}`);
    }
    throw new LiveError(`${hits.length} elements are called ${findText(find)}: ${hits.slice(0, 6).map((e) => `${e.ref} ${e.role} "${e.name}"${e.window ? ` in "${e.window}"` : ""}`).join(", ")}. Use one of these references, or nth.`);
  }

  /** Go through menus. What is not open yet is opened on the way. */
  private async menu(run: Run, path: string): Promise<string> {
    const names = menuPath(path);
    if (names.length === 0) throw new LiveError('menu needs a path, such as "File > Export > PDF".');
    return this.whole(run, { do: "menu", path }, async () => {
      let at: Element | undefined;
      for (const [i, name] of names.entries()) {
        const pick = async (ms: number) => {
          for (const role of i === 0 ? ["menu item", "button", undefined] : ["menu item", undefined]) {
            const hits = await this.look$(run, { name, ...(role ? { role } : {}) }, role ? 0 : ms);
            const below = at ? hits.filter((e) => e.path.length > at!.path.length && at!.path.every((n, k) => e.path[k] === n)) : hits;
            const hit = (below.length > 0 ? below : hits).find((e) => e.ref !== at?.ref && e.role !== "label");
            if (hit && plainName(hit.name).startsWith(plainName(name))) return hit;
          }
          return undefined;
        };
        let next = await pick(at ? 0 : 600);
        if (!next && at) {
          await this.one(run, { do: "click", ref: at.ref }, false);
          const until = Date.now() + this.findMs;
          while (!next && Date.now() < until) next = await pick(150);
        }
        if (!next) {
          const near = [...run.v.elements.values()].filter((e) => sameKind(e.role, "menu item")).slice(0, 12).map((e) => `"${e.name}"`);
          throw new LiveError(`There is no "${name}" in the menu${at ? ` "${at.name}"` : "s"}.${near.length > 0 ? ` There are: ${near.join(", ")}.` : ""}`);
        }
        at = next;
      }
      const said = gateByName({ do: "menu", path }) !== undefined && plainName(at!.name) === plainName(names.at(-1)!);
      await this.one(run, { do: "click", ref: at!.ref }, said);
      return `chose ${names.join(" › ")}`;
    });
  }

  private async waitFor(run: Run, step: Extract<LiveStep, { do: "wait_for" }>): Promise<string> {
    const find = step.appears ?? step.gone;
    if (!find) throw new LiveError("wait_for needs appears or gone.");
    run.dynamic = true;
    const most = Math.min(Math.max(0, step.ms ?? 10_000), MAX_WAIT_FOR_MS);
    const t0 = Date.now();
    for (let first = true; ; first = false) {
      const stop = this.stopped(run.signal);
      if (stop) throw new LiveError(`stopped: ${stop}`);
      const v = await this.refresh(run.app);
      const hits = matches(v.elements.values(), find);
      const windows = await this.windowsLike(run, v, find);
      const took = `${((Date.now() - t0) / 1000).toFixed(1)} s`;
      if (step.appears && hits.length === 0 && windows.length > 0) return `after ${took} there is the window ${windows[0]}`;
      if (step.appears ? hits.length > 0 : hits.length + windows.length === 0) {
        if (run.quiet === 0) this.done_.push({ app: run.app, step: this.lasting(run.v, step) });
        return step.appears ? `${first ? "without waiting" : `after ${took}`} there is ${hits[0]!.ref} ${hits[0]!.role} "${hits[0]!.name}"${first ? ", which may have been there before: name something only the result has" : ""}` : `after ${took} ${findText(find)} is gone`;
      }
      if (Date.now() - t0 >= most) throw new LiveError(`After ${took} ${step.appears ? `there is still no ${findText(find)}` : `${findText(find)} is still there`}.`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** Windows that fit a name: this app's, and any other's that opened during the batch. */
  private async windowsLike(run: Run, v: AppView, find: Find): Promise<string[]> {
    if (find.name === undefined || (find.role !== undefined && !/window|dialog|alert|frame|chooser/i.test(find.role))) return [];
    const fits = (title: string) => plainName(title).includes(plainName(find.name!));
    const own = v.windows.filter((w) => (find.role !== undefined || DIALOGS.test(w.role)) && fits(w.title)).map((w) => JSON.stringify(w.title));
    return [...own, ...opened(run.before, await this.windows(), run.app).filter((w) => w.app !== run.app && fits(w.title)).map((w) => `${windowText(w, run.app)}, of another app`)];
  }

  /** The same steps for every row of a list. */
  private async each(run: Run, step: Extract<LiveStep, { do: "each" }>): Promise<string> {
    const list = step.find ? await this.locate(run, step.find) : this.element$(run.v, step.ref ?? "");
    if (!Array.isArray(step.steps) || step.steps.length === 0) throw new LiveError("each needs steps.");
    run.dynamic = true;
    await this.refresh(run.app);
    const words = (row: Element) => ` ${[row, ...[...run.v.elements.values()].filter((e) => e.path.length > row.path.length && row.path.every((n, i) => e.path[i] === n))].map((e) => `${e.name} ${e.text ?? ""}`).join(" ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
    const all = rowsOf(run.v.elements.values(), list);
    const where = step.where ? ` ${step.where.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} ` : undefined;
    const rows = where ? all.filter((r) => words(r).includes(where)) : all;
    if (rows.length === 0) throw new LiveError(where ? `None of the ${all.length} rows has the words "${step.where}".` : `${list.ref} has no rows that Fry can see.`);
    if (rows.length > MAX_ROWS) throw new LiveError(`${rows.length} rows are more than the ${MAX_ROWS} one step may go through. Narrow it down with where, or do them in parts.`);
    this.budget(rows.length * step.steps.length);
    return this.whole(run, step, async () => {
      let n = 0;
      for (const row of rows) {
        try {
          for (const s of step.steps) await this.inner(run, s, run.v.elements.get(row.ref) ?? row);
        } catch (error) {
          throw new LiveError(`Row ${n + 1} of ${rows.length} (${rowName(row, run.v)}): ${error instanceof Error ? error.message : String(error)}${n > 0 ? ` The ${n} before it are done.` : ""}`);
        }
        n++;
      }
      return `did it for ${n} row${n === 1 ? "" : "s"}${where ? ` of ${all.length}` : ""}: ${rows.slice(0, 12).map((r) => rowName(r, run.v)).join(", ")}${rows.length > 12 ? ", …" : ""}`;
    });
  }

  /** Do one thing to one element: asked about first when that is needed, kept in the journal, and with its way back. */
  private async one(run: Run, a: LiveAction, said: boolean): Promise<string> {
    const { app, v } = run;
    const el = "ref" in a && a.ref ? v.elements.get(a.ref) : undefined;
    // The batch was judged before it began. What was not known then is judged now.
    const why = run.dynamic || run.ask ? whyGated(app, a, el, el && /text|entry|terminal|document/.test(el.role) ? el : focused(v), a.do === "drag" ? v.elements.get(a.to) : undefined) : undefined;
    if (why) {
      run.gates?.push(why);
      if (run.ask) {
        if (!(await run.ask(`${app}: ${why}`))) throw new LiveError(`The user said no to this: ${why}. Do not try it another way.`);
        const stop = this.stopped(run.signal);
        if (stop) throw new LiveError(`stopped: ${stop}`);
      } else if (!said) throw new LiveError(`this needs the user's yes: ${why}. It was not done. Call live_act again with this step alone${el ? `, by its reference ${el.ref}` : ""}: Fry asks them then.`);
    }
    // Opening a menu again does nothing twice.
    const press = a.do === "click" && el?.name && el.role !== "menu" && !el.editable ? `${app} ${plainName(el.name)}` : undefined;
    if (press && !run.exact && this.unseen.get(press) === "once") {
      this.unseen.set(press, "warned");
      throw new LiveError(`"${el!.name}" was pressed before for this request. That was done, and the app shows nothing for it. Pressing it again may do it twice, so it was not. Tell the user what was done. Only when you know that it did not work, send this step again.`);
    }
    if (press) run.pressed.push(press);
    if (this.status.actions >= (this.opts.maxActions ?? DEFAULT_MAX_ACTIONS)) this.budget(1);
    let lasting = run.quiet === 0 ? this.lasting(v, a) : undefined;
    if (a.do === "key" || a.do === "type" || a.do === "drag" || a.do === "hover") await this.toFront(app);
    const was = await this.valueBefore(app, a, el);
    // Said as the state it came to: turned "the other way", it would come to another next time.
    if (lasting && a.do === "toggle" && a.on === undefined && typeof was === "boolean") lasting = { ...lasting, on: !was } as LiveStep;
    const summary = await this.run(app, v, a);
    this.setStatus({ actions: this.status.actions + 1, current: app });
    if (a.do === "set" && el) run.filled = el.window;
    // macOS and Windows announce a change as it happens, so a shorter silence is enough there.
    if (a.do !== "wait") await this.helper.settle(app, this.placed ? 70 : undefined);
    this.trace(run, a, el, was, summary);
    if (lasting && a.do !== "read" && a.do !== "wait") this.done_.push({ app, ...(a.do === "click_at" ? {} : { step: lasting }), ...(why ? { gate: why } : {}) });
    return summary;
  }

  /**
   * Keys go to whatever is in front. The macOS and Windows drivers see to that themselves; here,
   * the app is brought forward when another one is known to be there.
   */
  private async toFront(app: string): Promise<void> {
    if (this.placed) return;
    const windows = (await this.helper.apps().catch(() => [])).filter((a) => a.name !== "gnome-shell").flatMap((a) => a.windows.map((w) => ({ app: a.name, active: w.active })));
    if (windows.some((w) => w.app === app && w.active)) return;
    // Without the overlay it is not certain which app is in front, unless one says so.
    if (!this.overlay && !windows.some((w) => w.active)) return;
    await this.focusApp(app);
  }

  private async valueBefore(app: string, a: LiveAction, el: Element | undefined): Promise<string | boolean | undefined> {
    if (!el || el.password) return undefined;
    if (a.do === "toggle") return isOn(el);
    if (a.do !== "set") return undefined;
    if (!el.more) return el.text ?? "";
    // Only the start of a long text is in the tree.
    const r = await this.helper.act({ app, path: el.path, role: el.role, name: el.name, action: "read" }).catch(() => undefined);
    return r?.text;
  }

  private trace(run: Run, a: LiveAction, el: Element | undefined, was: string | boolean | undefined, summary: string): void {
    if (a.do === "read" || a.do === "wait" || a.do === "scroll" || a.do === "focus" || a.do === "hover") return;
    const t: Trace = { app: run.app, text: summary };
    if (a.do === "set" && el && typeof was === "string") t.back = { ref: el.ref, key: "set", now: a.text, was };
    else if (a.do === "toggle" && el && typeof was === "boolean") {
      const now = a.on ?? !was;
      if (now !== was) t.back = { ref: el.ref, key: "toggle", now, was };
    } else t.none = a.do === "type" || a.do === "key" ? "keys that were typed" : a.do === "set" ? "a text whose old value is not known" : a.do === "drag" ? "a drag" : "a press";
    run.trace.push(t);
    const words = (x: string | boolean | undefined) => (typeof x === "boolean" ? (x ? "on" : "off") : x);
    const after = a.do === "set" || a.do === "type" ? a.text : a.do === "key" ? a.keys : a.do === "toggle" ? words(a.on ?? !was) : a.do === "click_at" ? `${a.x},${a.y}` : a.do === "drag" ? describeRef(a.to, run.v.elements) : undefined;
    this.opts.journal?.add({ app: run.app, do: a.do, ...(el?.window ? { window: el.window } : {}), ...(el ? { role: el.role } : {}), ...(el?.name ? { name: el.name } : {}), ...(words(was) !== undefined ? { before: words(was)! } : {}), ...(after !== undefined ? { after } : {}) });
  }

  /** Take the last batch back, when every step of it has a way back (Phase 15 §6). */
  async undo(): Promise<string> {
    this.live();
    if (this.last.length === 0) return "There is nothing to take back.";
    const stuck = this.last.filter((t) => t.none);
    if (stuck.length > 0) return `I cannot take this back: ${stuck.map((t) => `${t.text} (${t.none} has no way back)`).join("; ")}. Nothing was changed. Try the app's own undo.`;
    const steps = this.last.filter((t) => t.back).reverse();
    if (steps.length === 0) return "The last steps changed nothing.";
    // All of it is looked at before anything is changed.
    for (const app of new Set(steps.map((t) => t.app))) await this.refresh(await this.resolveApp(app));
    const seen = new Set<string>();
    for (const { app, back } of steps) {
      const el = this.view(app).elements.get(back!.ref);
      if (!el) return `I cannot take this back: ${back!.ref} is not in ${app} any more. Nothing was changed.`;
      if (seen.has(`${app} ${el.ref}`)) continue;
      seen.add(`${app} ${el.ref}`);
      const now = back!.key === "toggle" ? isOn(el) : el.more ? undefined : (el.text ?? "");
      if (now !== undefined && now !== back!.now) return `I cannot take this back: "${el.name || el.role}" in ${app} was changed since. Nothing was changed.`;
    }
    const did: string[] = [];
    for (const { app, back } of steps) {
      const el = this.view(app).elements.get(back!.ref)!;
      await this.helper.act({ app, path: el.path, role: el.role, name: el.name, ...(back!.key === "toggle" ? { action: "toggle", on: back!.was as boolean } : { action: "set", text: back!.was as string }) });
      await this.helper.settle(app, this.placed ? 70 : undefined);
      this.opts.journal?.add({ app, do: "undo", role: el.role, name: el.name, after: String(back!.was) });
      did.push(`"${el.name || el.role}" is ${back!.key === "toggle" ? (back!.was ? "on" : "off") : JSON.stringify(back!.was)} again`);
      await this.refresh(app);
    }
    this.last = [];
    return `Taken back: ${did.join(", ")}.`;
  }

  /** Where an element is on the screen, for what only a pointer can do. It must be in view. */
  private async onScreen(app: string, el: Element): Promise<Rect> {
    const r = await this.helper.bounds({ app, path: el.path, role: el.role, name: el.name });
    const what = `${el.ref} ${el.role}${el.name ? ` "${el.name}"` : ""}`;
    let at = r.screen;
    let window = r.windowScreen;
    if (!this.placed) {
      const win = await this.windowOf(app, el.window);
      if (!win) throw new LiveError("On this desktop Fry knows where things are on the screen only with its overlay (fry live --install-overlay). Take another way: a menu, cut and paste, or keys.");
      if (r.bounds) {
        const [x, y] = screenOrigin(win, r.window);
        at = [x + r.bounds[0], y + r.bounds[1], r.bounds[2], r.bounds[3]];
        window = win.frame;
      }
    }
    if (!at || at[2] <= 0 || at[3] <= 0) throw new LiveError(`The app does not say where ${what} is.`);
    const [cx, cy] = [at[0] + at[2] / 2, at[1] + at[3] / 2];
    if (window && (cx < window[0] || cy < window[1] || cx > window[0] + window[2] || cy > window[1] + window[3])) throw new LiveError(`${what} is out of view: scroll to it first.`);
    return at;
  }

  private element$(v: AppView, ref: string): Element {
    const el = v.elements.get(ref);
    if (!el) throw new LiveError(`There is no ${ref} in ${v.name}. Look again: the screen may have changed.`);
    return el;
  }

  private async run(app: string, v: AppView, a: LiveAction): Promise<string> {
    const target = (el: Element) => ({ app, path: el.path, role: el.role, name: el.name });
    // These drivers put the app in front before they type; keys go to whatever is.
    const at = this.placed ? { app } : {};
    const label = (el: Element) => `${el.ref} ${el.role}${el.name ? ` "${el.name}"` : ""}`;
    switch (a.do) {
      case "click": {
        const el = this.element$(v, a.ref);
        if (el.states.length > 0 && el.actions.length > 0 && !el.states.includes("sensitive")) throw new LiveError(`${label(el)} is disabled.`);
        const r = await this.helper.act({ ...target(el), action: "click" });
        return `pressed ${label(el)}${r.via && r.via !== "click" ? ` (${r.via})` : ""}`;
      }
      case "set": {
        const el = this.element$(v, a.ref);
        if (el.password) throw new LiveError("That is a password field: Fry does not type passwords. Ask the user to type it.");
        const r = await this.helper.act({ ...target(el), action: "set", text: a.text });
        return `set ${label(el)} to ${JSON.stringify(a.text)}${r.text !== undefined && r.text !== a.text ? `, which the app shows as ${JSON.stringify(r.text)}` : ""}`;
      }
      case "type": {
        if (a.ref) {
          const el = this.element$(v, a.ref);
          if (el.password) throw new LiveError("That is a password field: Fry does not type passwords. Ask the user to type it.");
          await this.helper.act({ ...target(el), action: "focus" });
        }
        await this.ensureInput();
        await this.helper.keys({ text: a.text, ...at });
        return `typed ${JSON.stringify(a.text)}${a.ref ? ` into ${a.ref}` : ""}`;
      }
      case "key":
        await this.ensureInput();
        await this.helper.keys({ combo: a.keys, ...at });
        return `pressed ${a.keys}`;
      case "toggle": {
        const el = this.element$(v, a.ref);
        const r = await this.helper.act({ ...target(el), action: "toggle", ...(a.on !== undefined ? { on: a.on } : {}) });
        return r.changed === false ? `${label(el)} was already ${a.on ? "on" : "off"}` : `toggled ${label(el)}`;
      }
      case "select": {
        const el = this.element$(v, a.ref);
        await this.helper.act({ ...target(el), action: "select" });
        return `selected ${label(el)}`;
      }
      case "scroll": {
        const el = this.element$(v, a.ref);
        const r = await this.helper.act({ ...target(el), action: "scroll" });
        return r.changed === false ? `${label(el)} has nothing further to scroll` : `scrolled to ${label(el)}`;
      }
      case "focus": {
        const el = this.element$(v, a.ref);
        await this.helper.act({ ...target(el), action: "focus" });
        return `focused ${label(el)}`;
      }
      case "read": {
        const el = this.element$(v, a.ref);
        if (el.password) throw new LiveError("That is a password field: Fry does not read it.");
        const r = await this.helper.act({ ...target(el), action: "read" });
        const text = r.text ?? "";
        return `read ${label(el)}: ${JSON.stringify(text.length > 4000 ? `${text.slice(0, 4000)}…` : text)}${r.value !== undefined ? ` (value ${r.value})` : ""}`;
      }
      case "hover": {
        const el = this.element$(v, a.ref);
        const [x, y, w, h] = await this.onScreen(app, el);
        await this.ensureInput();
        await this.helper.pointer({ x: Math.round(x + w / 2), y: Math.round(y + h / 2), onScreen: true, hover: true, ...at });
        return `moved the pointer onto ${label(el)}`;
      }
      case "drag": {
        const el = this.element$(v, a.ref);
        const to = this.element$(v, a.to);
        if (el.ref === to.ref) throw new LiveError("drag needs another element to drop it on.");
        const [x, y, w, h] = await this.onScreen(app, el);
        const [tx, ty, tw, th] = await this.onScreen(app, to);
        await this.ensureInput();
        const down = a.side === "before" ? 0.12 : a.side === "after" ? 0.88 : 0.5;
        await this.helper.pointer({ x: Math.round(x + w / 2), y: Math.round(y + h / 2), onScreen: true, drag: true, toX: Math.round(tx + tw / 2), toY: Math.round(ty + th * down), ...at });
        return `dragged ${label(el)} ${a.side ?? "onto"} ${label(to)}`;
      }
      case "click_at": {
        const f = this.lastFrame;
        if (!f) throw new LiveError("click_at needs a screen image first: live_look with pixels.");
        await this.ensureInput();
        const scale = f.screenWidth / f.width;
        await this.helper.pointer({ x: a.x * scale, y: a.y * scale, button: a.button ?? "left", ...(a.double ? { double: true } : {}), ...at });
        return `clicked at ${a.x},${a.y}`;
      }
      case "wait": {
        const ms = Math.min(Math.max(0, a.ms), MAX_WAIT_MS);
        await new Promise((r) => setTimeout(r, ms));
        return `waited ${ms} ms`;
      }
    }
  }

  /** Open an installed app by name, then wait for its window. */
  async openApp(name: string): Promise<string> {
    this.live();
    if (this.hidden(name)) throw new LiveError(`${name} is ${this.access(name) === "never" ? this.closedText(name) : "blacked out: Fry never opens or reads it"}.`);
    if (!this.allowed(name)) throw new LiveError(`${name} is not allowed in this live session. Ask the user to add it with /live apps.`);
    const r = await this.helper.openApp(name);
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const apps = await this.helper.apps();
      const found = apps.find((a) => a.windows.length > 0 && (a.id === r.desktopId || a.name.toLowerCase().includes(name.toLowerCase()) || a.windows.some((w) => w.title.toLowerCase().includes(name.toLowerCase()) || w.title.toLowerCase().includes(r.name.toLowerCase()))));
      if (found) {
        if (this.hidden(found)) throw new LiveError(`${found.name} is blacked out: Fry never reads it.`);
        if (!this.allowed(found) && this.opts.apps !== "all") this.opts.apps = [...this.opts.apps, found.name];
        this.done_.push({ app: found.name, opened: name });
        this.opts.journal?.add({ app: found.name, do: "open" });
        return `Opened ${r.name}: its app is "${found.name}", window "${found.windows[0]!.title}".`;
      }
      await new Promise((res) => setTimeout(res, 200));
    }
    return `Started ${r.name}, but no window appeared within 10 s.`;
  }

  /**
   * Bring a running app forward. Wayland lets no program raise another's window, and focusing an
   * element does not raise its window, so this does what a person does: Alt+Tab (§7.2). Holding
   * Alt and tapping Tab n times picks the n-th most recent app; a switch moves only the apps
   * already passed, so trying n = 1, 2, 3… reaches every app once.
   */
  async focusApp(app: string): Promise<string> {
    this.live();
    const name = await this.resolveApp(app);
    const isActive = async () => (await this.helper.apps()).find((a) => a.name === name)?.windows.some((w) => w.active) === true;
    if (await isActive()) return `${name} is already in front.`;
    if (this.placed && this.helper.activate) {
      const { ok } = await this.helper.activate(name);
      return ok ? `${name} is in front now.` : `Could not bring ${name} forward. Ask the user to click its window.`;
    }
    // With the overlay, the window is raised directly (§14.2).
    if (this.overlay) {
      const app$ = (await this.helper.apps()).find((a) => a.name === name);
      const wins = (await this.helper.shell("Windows").catch(() => ({ windows: [] as ShellWindow[] }))).windows.filter((w) => w.pid === app$?.pid);
      const win = wins.find((w) => !w.minimized) ?? wins[0];
      if (win) {
        await this.helper.shell("Activate", [win.id]).catch(() => {});
        for (let i = 0; i < 10; i++) {
          if (await isActive()) return `${name} is in front now.`;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    }
    await this.ensureInput();
    const running = (await this.helper.apps()).filter((a) => a.name !== "gnome-shell" && a.windows.length > 0).length;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let n = 1; n <= Math.max(1, running); n++) {
      await this.helper.keys({ combo: "alt+Tab", repeat: n });
      await wait(this.opts.focusDelayMs ?? 400);
      if (await isActive()) return `${name} is in front now.`;
    }
    return `Could not bring ${name} forward with Alt+Tab. Ask the user to click its window.`;
  }
}

/**
 * Where a window's accessibility coordinates start on screen. Wayland gives apps no screen
 * positions; GTK 3 counts from its surface (shadow included), GTK 4 from the visible frame. The
 * size the app reports for its window says which: it matches one of the two rectangles.
 */
export function screenOrigin(win: ShellWindow, reported?: [number, number]): [number, number] {
  if (!reported) return [win.buffer[0], win.buffer[1]];
  const off = (r: [number, number, number, number]) => Math.abs(r[2] - reported[0]) + Math.abs(r[3] - reported[1]);
  const r = off(win.frame) <= off(win.buffer) ? win.frame : win.buffer;
  return [r[0], r[1]];
}

/** A step in words, for the overlay's "next" list: "click Send", "set Name to Ada". */
export function describeAction(a: LiveAction, elements: Map<string, Element>): string {
  const what = (ref: string) => {
    const el = elements.get(ref);
    return el ? (el.name ? `"${el.name}"` : el.role) : ref;
  };
  const short = (t: string) => JSON.stringify(t.length > 24 ? `${t.slice(0, 24)}…` : t);
  switch (a.do) {
    case "click":
      return `click ${what(a.ref)}`;
    case "set":
      return `set ${what(a.ref)} to ${short(a.text)}`;
    case "type":
      return `type ${short(a.text)}${a.ref ? ` into ${what(a.ref)}` : ""}`;
    case "key":
      return `press ${a.keys}`;
    case "toggle":
      return `turn ${what(a.ref)} ${a.on === false ? "off" : a.on ? "on" : "over"}`;
    case "select":
      return `select ${what(a.ref)}`;
    case "scroll":
      return `scroll to ${what(a.ref)}`;
    case "read":
      return `read ${what(a.ref)}`;
    case "focus":
      return `focus ${what(a.ref)}`;
    case "hover":
      return `point at ${what(a.ref)}`;
    case "drag":
      return `drag ${what(a.ref)} ${a.side ?? "onto"} ${what(a.to)}`;
    case "click_at":
      return `click at ${a.x},${a.y}`;
    case "wait":
      return `wait ${a.ms} ms`;
  }
}

/** Which part of an expectation does not hold, in words, or undefined when it holds. */
export function unmet(expect: Expectation, elements: Map<string, Element>): string | undefined {
  const all = [...elements.values()];
  if (expect.appears) {
    const { role, name } = expect.appears;
    const hit = all.some((e) => (!role || e.role === role) && (e.name === name || e.text === name || e.name.includes(name)));
    if (!hit) return `${role ?? "an element"} "${name}" to appear`;
  }
  if (expect.gone && elements.has(expect.gone)) return `${expect.gone} to be gone`;
  if (expect.state) {
    const el = elements.get(expect.state.ref);
    if (!el) return `${expect.state.ref} to be ${expect.state.has} (it is gone)`;
    if (!el.states.includes(expect.state.has)) return `${expect.state.ref} to be ${expect.state.has}`;
  }
  if (expect.text) {
    const el = elements.get(expect.text.ref);
    const text = el?.text ?? el?.name ?? "";
    if (expect.text.equals !== undefined && text !== expect.text.equals) return `${expect.text.ref} to read ${JSON.stringify(expect.text.equals)}, not ${JSON.stringify(text)}`;
    if (expect.text.contains !== undefined && !text.includes(expect.text.contains)) return `${expect.text.ref} to contain ${JSON.stringify(expect.text.contains)}`;
  }
  return undefined;
}

