import type { AppInfo, HelperApi, HelperEvent, ListenOptions, ShellWindow } from "../src/helper.js";
import type { RawNode, RawTree } from "../src/tree.js";

/** A control in a fake app. */
export interface FakeControl {
  role: string;
  name: string;
  text?: string;
  states?: string[];
  actions?: string[];
  password?: boolean;
  editable?: boolean;
  /** What pressing it does to the app. */
  onPress?: (app: FakeApp) => void;
  /** What is in it: a row's parts, a menu's items. */
  inside?: FakeControl[];
}

export interface FakeApp {
  name: string;
  title: string;
  active?: boolean;
  controls: FakeControl[];
  /** An open dialog. */
  dialog?: { title: string; controls: FakeControl[] };
  /** Whatever the app's buttons change. */
  state?: Record<string, unknown>;
}

/**
 * A helper with apps held in memory (Phase 8 §13): it answers like the real one, so the
 * controller and tools are tested in Node with no desktop.
 */
export class FakeHelper implements HelperApi {
  readonly calls: { method: string; params: unknown }[] = [];
  readonly keys_: string[] = [];
  locked_ = false;
  inputStarted = 0;
  private listeners = new Set<(e: HelperEvent) => void>();
  /** Called after each act, for tests that interrupt mid-batch. */
  afterAct?: (n: number) => void;
  private acts = 0;

  /** A stand-in overlay extension (§14.2): what it was told, in order. */
  overlay = false;
  readonly shellCalls: { method: string; args: unknown[] }[] = [];
  takeover_ = true;
  listening: ListenOptions | undefined;
  muted = false;
  readonly frames: { paint?: number[][]; grid?: boolean }[] = [];

  constructor(public apps_: FakeApp[]) {}

  emit(e: HelperEvent): void {
    for (const l of this.listeners) l(e);
  }

  async hello() {
    return { version: 2, backend: "mutter" as const, apps: this.apps_.length, ...(this.overlay ? { shell: "1" } : {}) };
  }

  windows(): ShellWindow[] {
    return this.apps_.map((a, i) => ({ id: 1000 + i, title: a.title, pid: 100 + i, app: `${a.name}.desktop`, wmClass: a.name, frame: [100 * i, 50, 400, 300], buffer: [100 * i - 10, 40, 420, 320], focused: a.active === true, minimized: false }));
  }

  async shell(method: string, args: unknown[] = []): Promise<never> {
    if (!this.overlay) throw new Error("The overlay extension is not running.");
    this.shellCalls.push({ method, args });
    if (method === "Windows") return { windows: this.windows() } as never;
    if (method === "Activate") {
      const i = (args[0] as number) - 1000;
      this.apps_.forEach((a, j) => (a.active = j === i));
      return { result: true } as never;
    }
    return { result: null } as never;
  }

  async bounds(req?: { path?: readonly number[] }) {
    // One below the other, by their place in the window.
    const n = req?.path?.[2] ?? 0;
    return { bounds: [10, 20 + 40 * n, 100, 30] as [number, number, number, number] };
  }

  async takeover() {
    return { available: this.takeover_ };
  }

  async listen(opts: ListenOptions) {
    this.listening = opts;
    return { ok: true };
  }

  async unlisten() {
    this.listening = undefined;
    return { ok: true };
  }

  async mute(on: boolean) {
    this.muted = on;
    return { ok: true };
  }

  async apps(): Promise<AppInfo[]> {
    this.calls.push({ method: "apps", params: {} });
    return [{ name: "gnome-shell", pid: 1, windows: [{ title: "Main stage", role: "window", active: false }] }, ...this.apps_.map((a, i) => ({ name: a.name, pid: 100 + i, windows: [{ title: a.title, role: "frame", active: a.active === true && !a.dialog }, ...(a.dialog ? [{ title: a.dialog.title, role: "dialog", active: a.active === true }] : [])] }))];
  }

  private app(name: string): FakeApp {
    const app = this.apps_.find((a) => a.name.toLowerCase() === name.toLowerCase());
    if (!app) throw new Error(`No running app is called "${name}".`);
    return app;
  }

  async tree(name: string): Promise<RawTree> {
    this.calls.push({ method: "tree", params: { name } });
    const app = this.app(name);
    const node = (c: FakeControl, path: number[]): RawNode => ({
      path,
      role: c.role,
      name: c.name,
      states: c.states ?? ["sensitive"],
      ...(c.actions ? { actions: c.actions } : c.role.includes("button") || c.role === "check box" ? { actions: ["click"] } : {}),
      ...(c.password ? { password: true } : {}),
      ...(c.editable ? { editable: true } : {}),
      ...(c.text !== undefined && !c.password ? { text: c.text } : {}),
      ...(c.inside ? { children: c.inside.map((x, k) => node(x, [...path, k])) } : {}),
    });
    const controls = app.controls.map((c, i) => node(c, [0, 0, i]));
    return {
      app: app.name,
      pid: 100,
      truncated: false,
      root: { path: [], role: "application", name: app.name, children: [{ path: [0], role: "frame", name: app.title, states: app.active ? ["active"] : [], children: [{ path: [0, 0], role: "filler", name: "", children: controls }] }, ...(app.dialog ? [{ path: [1], role: "dialog", name: app.dialog.title, states: ["active"], children: [{ path: [1, 0], role: "filler", name: "", children: app.dialog.controls.map((c, i) => node(c, [1, 0, i])) }] }] : [])] },
    };
  }

  async act(req: Parameters<HelperApi["act"]>[0]) {
    this.calls.push({ method: "act", params: req });
    const app = this.app(req.app);
    let c = (req.path[0] === 1 ? app.dialog?.controls : app.controls)?.[req.path[2]!];
    for (const k of req.path.slice(3)) c = c?.inside?.[k];
    if (!c || c.role !== req.role || c.name !== req.name) throw new Error("That element is no longer there. Look again.");
    if (c.password && (req.action === "set" || req.action === "read")) throw new Error("That is a password field.");
    this.acts++;
    try {
      switch (req.action) {
        case "click":
        case "select":
          c.onPress?.(app);
          if (c.role === "check box") toggle(c);
          return { ok: true, via: "click" };
        case "set":
          c.text = req.text ?? "";
          return { ok: true };
        case "toggle": {
          const on = (c.states ?? []).includes("checked");
          if (req.on !== undefined && req.on === on) return { ok: true, changed: false };
          toggle(c);
          return { ok: true, changed: true };
        }
        case "read":
          return { ok: true, name: c.name, text: c.text ?? "" };
        default:
          return { ok: true };
      }
    } finally {
      this.afterAct?.(this.acts);
    }
  }

  async keys(req: { combo: string; repeat?: number } | { text: string }) {
    this.keys_.push("combo" in req ? `combo:${req.combo}${req.repeat ? `×${req.repeat}` : ""}` : `text:${req.text}`);
    // Alt+Tab with n taps brings the n-th other app forward, as a window switcher would.
    if ("combo" in req && req.combo === "alt+Tab") {
      const others = this.apps_.filter((a) => !a.active);
      const target = others[(req.repeat ?? 1) - 1];
      if (target) for (const a of this.apps_) a.active = a === target;
    }
    return { ok: true };
  }

  async pointer(req: { x: number; y: number }) {
    this.calls.push({ method: "pointer", params: req });
    return { ok: true };
  }

  async settle() {
    return { settled: true, events: 1, ms: 1 };
  }

  async frame(maxWidth = 1280, opts: { paint?: number[][]; grid?: boolean } = {}) {
    this.frames.push(opts);
    return { png: "iVBORw0KGgo=", width: Math.min(maxWidth, 1280), height: 800, screenWidth: 2560, screenHeight: 1600 };
  }

  async openApp(name: string) {
    this.apps_.push({ name: name.toLowerCase(), title: name, controls: [] });
    return { ok: true, desktopId: `${name}.desktop`, name };
  }

  async startInput() {
    this.inputStarted++;
    return { restoreToken: "token-1" };
  }

  async locked() {
    return { locked: this.locked_ };
  }

  async watch() {
    return { ok: true };
  }

  async stop() {}

  onEvent(listener: (event: HelperEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function toggle(c: FakeControl): void {
  const states = c.states ?? ["sensitive"];
  c.states = states.includes("checked") ? states.filter((s) => s !== "checked") : [...states, "checked"];
}

/** A mail app with a draft: To, Subject, a Send button, and a status label. */
export function mailApp(): FakeApp {
  const app: FakeApp = {
    name: "geary",
    title: "New message",
    active: true,
    state: { sent: false },
    controls: [
      { role: "text", name: "To", text: "", editable: true },
      { role: "text", name: "Subject", text: "", editable: true },
      { role: "check box", name: "Request receipt" },
      { role: "button", name: "Send", onPress: (a) => (a.state!.sent = true) },
      { role: "label", name: "Draft", text: "draft" },
      { role: "password text", name: "Account password", password: true },
    ],
  };
  // The status label's name follows its text, as GTK labels do.
  Object.defineProperty(app.controls[4]!, "name", { get: () => (app.state!.sent ? "Message sent" : "Draft"), enumerable: true });
  return app;
}
