import type { AppInfo, HelperApi, HelperEvent } from "../src/helper.js";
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
}

export interface FakeApp {
  name: string;
  title: string;
  active?: boolean;
  controls: FakeControl[];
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

  constructor(public apps_: FakeApp[]) {}

  emit(e: HelperEvent): void {
    for (const l of this.listeners) l(e);
  }

  async hello() {
    return { version: 1, backend: "mutter" as const, apps: this.apps_.length };
  }

  async apps(): Promise<AppInfo[]> {
    this.calls.push({ method: "apps", params: {} });
    return [{ name: "gnome-shell", pid: 1, windows: [{ title: "Main stage", role: "window", active: false }] }, ...this.apps_.map((a, i) => ({ name: a.name, pid: 100 + i, windows: [{ title: a.title, role: "frame", active: a.active === true }] }))];
  }

  private app(name: string): FakeApp {
    const app = this.apps_.find((a) => a.name.toLowerCase() === name.toLowerCase());
    if (!app) throw new Error(`No running app is called "${name}".`);
    return app;
  }

  async tree(name: string): Promise<RawTree> {
    this.calls.push({ method: "tree", params: { name } });
    const app = this.app(name);
    const controls: RawNode[] = app.controls.map((c, i) => ({
      path: [0, 0, i],
      role: c.role,
      name: c.name,
      states: c.states ?? ["sensitive"],
      ...(c.actions ? { actions: c.actions } : c.role.includes("button") || c.role === "check box" ? { actions: ["click"] } : {}),
      ...(c.password ? { password: true } : {}),
      ...(c.editable ? { editable: true } : {}),
      ...(c.text !== undefined && !c.password ? { text: c.text } : {}),
    }));
    return {
      app: app.name,
      pid: 100,
      truncated: false,
      root: { path: [], role: "application", name: app.name, children: [{ path: [0], role: "frame", name: app.title, states: app.active ? ["active"] : [], children: [{ path: [0, 0], role: "filler", name: "", children: controls }] }] },
    };
  }

  async act(req: Parameters<HelperApi["act"]>[0]) {
    this.calls.push({ method: "act", params: req });
    const app = this.app(req.app);
    const c = app.controls[req.path[2]!];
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

  async frame(maxWidth = 1280) {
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
