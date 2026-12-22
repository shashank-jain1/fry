import { appBlackedOut, type Blackout, blackout as defaultBlackout, gateForElement, gateForKeys, gateForText, titleBlackedOut } from "./gates.js";
import type { AppInfo, HelperApi, Rect, ShellWindow } from "./helper.js";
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
}

const DEFAULT_MAX_ACTIONS = 300;
/** The longest a voice hold keeps the next action waiting (§14.3). */
const HOLD_MAX_MS = 15_000;
const MAX_WAIT_MS = 5000;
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
        if (this.opts.working?.() !== false) this.pause("you used the mouse or keyboard");
      }
      else if (e.event === "input-ended") this.stop("screen sharing was stopped from the desktop");
      else if (e.event === "screen-locked") this.pause("the screen locked");
      else if (e.event === "exit") this.stop("the helper stopped");
      else if (e.event === "shell-command") {
        if (e.command === "pause") this.pause("paused from the bar");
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
    void this.helper.shell("Status", [JSON.stringify({ state: s.state, ...(s.current ? { app: s.current } : {}), actions: s.actions, next: this.next, ...extra })]).catch(() => {});
  }

  /** Mark the element the next step acts on, and wait a moment so a watcher sees it first. */
  private async preview(app: string, v: AppView, action: LiveAction, rest: string[]): Promise<void> {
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
    this.setStatus({ actions: 0 });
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

  /** Blacked out by name, or on macOS by bundle id, since app names there are translated. */
  private hidden(app: AppInfo | string): boolean {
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
    if (this.hidden(found)) throw new LiveError(`${found.name} is blacked out: Fry never reads it.`);
    if (!this.allowed(found)) throw new LiveError(`${found.name} is not allowed in this live session. Ask the user to add it with /live apps.`);
    return found.name;
  }

  private view(name: string): AppView {
    let v = this.views.get(name);
    if (!v) {
      v = { name, refs: new RefTable(), lines: [], elements: new Map() };
      this.views.set(name, v);
    }
    return v;
  }

  private async read(name: string): Promise<{ lines: string[]; elements: Map<string, Element> }> {
    const tree = await this.helper.tree(name);
    const v = this.view(name);
    const f = formatTree(tree, v.refs, { hideWindow: (t) => titleBlackedOut(this.rules, t), gated: (el) => gateForElement(el, el.window) !== undefined });
    return f;
  }

  /** Look at an app: its tree, or what changed since the last look, and optionally a frame. */
  async look(app: string, opts: { since?: "last"; pixels?: boolean | "grid"; imagesAllowed?: boolean } = {}): Promise<LookResult> {
    this.live();
    const name = await this.resolveApp(app);
    const v = this.view(name);
    const before = v.lines;
    const now = await this.read(name);
    v.lines = now.lines;
    v.elements = now.elements;
    this.setStatus({ current: name });
    let text: string;
    if (opts.since === "last" && before.length > 0) {
      const diff = diffLines(before, now.lines);
      text = diff.length === 0 ? `${name}: no change since the last look.` : `${name}, changes since the last look:\n${diff.join("\n")}`;
    } else text = now.lines.join("\n");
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
  gate(app: string, actions: LiveAction[]): string | undefined {
    const v = this.viewFor(app);
    let focus = v ? [...v.elements.values()].find((e) => e.states.includes("focused")) : undefined;
    for (const a of actions) {
      const target = "ref" in a && a.ref ? v?.elements.get(a.ref) : undefined;
      // What an earlier step of the batch puts the cursor in is where a later one types.
      if (target && (a.do === "focus" || a.do === "click" || a.do === "set") && /text|entry|terminal|document/.test(target.role)) focus = target;
      if (a.do === "type" || a.do === "set") {
        const why = gateForText(a.text, a.do === "set" ? target : focus, app);
        if (why) return `${app}: ${JSON.stringify(a.text.trim().slice(0, 80))} — ${why}`;
      }
      if (a.do === "key") {
        const why = gateForKeys(a.keys, focus, app);
        if (why) return `${app}: ${a.keys} — ${why}`;
        continue;
      }
      if (a.do === "type" && /\n$/.test(a.text) && focus) {
        const why = gateForKeys("return", focus, app);
        if (why) return `${app}: Enter — ${why}`;
      }
      if (a.do === "click" || a.do === "toggle" || a.do === "select") {
        const el = v?.elements.get(a.ref);
        const why = el ? gateForElement(el, el.window) : undefined;
        if (why) return `${app}: ${el!.role} "${el!.name}" — ${why}`;
      }
      if (a.do === "click_at") return `${app}: a click at ${a.x},${a.y} in the screen image — Fry cannot tell what is there`;
    }
    // Without takeover, moving the mouse would not stop Fry: it asks before every batch (§14.5).
    if (!this.takeoverAvailable && actions.some((a) => a.do !== "wait" && a.do !== "read")) return `${app}: ${actions.length} step${actions.length === 1 ? "" : "s"} — this desktop does not tell Fry when you take over, so it asks before each batch`;
    return undefined;
  }

  /** Run a batch: each action, a wait for the app to settle, and its expectation. */
  async act(app: string, actions: LiveAction[], signal?: AbortSignal): Promise<BatchResult> {
    this.live();
    const name = await this.resolveApp(app);
    const locked = await this.helper.locked();
    if (locked.locked) throw new LiveError("The screen is locked, so Fry does nothing. Ask the user to unlock it.");
    const max = this.opts.maxActions ?? DEFAULT_MAX_ACTIONS;
    if (this.status.actions + actions.length > max) throw new LiveError(`This live session has used ${this.status.actions} of its ${max} actions. Ask the user before going on.`);
    const v = this.view(name);
    if (v.lines.length === 0) {
      const now = await this.read(name);
      v.lines = now.lines;
      v.elements = now.elements;
    }
    const start = v.lines;
    const log: string[] = [];
    let ok = true;
    let done = 0;
    for (const [i, action] of actions.entries()) {
      if (i > 0) await this.whileHeld(signal);
      if (signal?.aborted) {
        log.push(`${i + 1}. not run: interrupted`);
        ok = false;
        break;
      }
      if (this.status.state !== "live") {
        log.push(`${i + 1}. not run: paused, ${this.status.reason}`);
        ok = false;
        break;
      }
      try {
        await this.preview(name, v, action, actions.slice(i).map((a) => describeAction(a, v.elements)));
        if (this.status.state !== "live") {
          log.push(`${i + 1}. not run: paused, ${this.status.reason}`);
          ok = false;
          break;
        }
        const summary = await this.run(name, v, action);
        this.setStatus({ actions: this.status.actions + 1, current: name });
        done++;
        // macOS and Windows announce a change as it happens, so a shorter silence is enough there.
        if (action.do !== "wait") await this.helper.settle(name, this.placed ? 70 : undefined);
        if (action.expect) {
          // Some apps update a moment later: check again for a while before calling it unmet.
          let miss: string | undefined;
          const until = Date.now() + EXPECT_WAIT_MS;
          for (;;) {
            const now = await this.read(name);
            v.lines = now.lines;
            v.elements = now.elements;
            miss = unmet(action.expect, now.elements);
            if (!miss || Date.now() >= until) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (miss) {
            log.push(`${i + 1}. ${summary}; expected ${miss}, which is not so`);
            ok = false;
            break;
          }
        }
        log.push(`${i + 1}. ${summary}`);
      } catch (error) {
        log.push(`${i + 1}. failed: ${error instanceof Error ? error.message : String(error)}`);
        ok = false;
        break;
      }
    }
    if (done < actions.length && ok) ok = false;
    if (this.overlay) {
      this.next = [];
      this.pushStatus();
      await this.helper.shell("Show", ["[]"]).catch(() => {});
    }
    const after = await this.read(name).catch(() => undefined);
    let changes = "";
    if (after) {
      v.lines = after.lines;
      v.elements = after.elements;
      const diff = diffLines(start, after.lines);
      changes = diff.length === 0 ? "\nNo change in the app." : `\nChanges in ${name}:\n${diff.join("\n")}`;
    }
    const head = ok ? `Done ${done} of ${actions.length} in ${name}.` : `Stopped after ${done} of ${actions.length} in ${name}.`;
    return { ok, done, text: `${head}\n${log.join("\n")}${changes}` };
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
    if (appBlackedOut(this.rules, name)) throw new LiveError(`${name} is blacked out: Fry never opens or reads it.`);
    if (!this.allowed(name)) throw new LiveError(`${name} is not allowed in this live session. Ask the user to add it with /live apps.`);
    const r = await this.helper.openApp(name);
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const apps = await this.helper.apps();
      const found = apps.find((a) => a.windows.length > 0 && (a.id === r.desktopId || a.name.toLowerCase().includes(name.toLowerCase()) || a.windows.some((w) => w.title.toLowerCase().includes(name.toLowerCase()) || w.title.toLowerCase().includes(r.name.toLowerCase()))));
      if (found) {
        if (this.hidden(found)) throw new LiveError(`${found.name} is blacked out: Fry never reads it.`);
        if (!this.allowed(found) && this.opts.apps !== "all") this.opts.apps = [...this.opts.apps, found.name];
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

