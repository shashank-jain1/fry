import { describeElement, type DoneStep, type LiveController } from "./controller.js";
import type { HelperApi, HelperEvent } from "./helper.js";
import { type LiveStep, plainName, sameKind } from "./steps.js";
import type { Element } from "./tree.js";

/**
 * "Watch me" (Phase 15 §7): the user does something once, and Fry keeps it as a routine. What is
 * kept are controls and what they came to, never keys as they are typed: a text is read from its
 * field afterwards, a password never. What Fry could not make out is said, not guessed.
 */
export interface Shown {
  steps: DoneStep[];
  /** What was not understood, in words, with the step it came after. */
  unsure: string[];
  /** The texts that were filled in: any of them may be different another time. */
  texts: { field: string; text: string }[];
}

/** Parts of the desktop that lead to an app, and are not what was shown. */
const DESKTOP = /^(gnome-shell|dock|systemuiserver|control cent(er|re)|spotlight|notification cent(er|re)|windows shell experience host|search|start|shellexperiencehost)$/i;
const POLL_MS = 400;
const DOUBLE_MS = 500;

type Click = Extract<HelperEvent, { event: "user-click" }>;
type Seen = NonNullable<Awaited<ReturnType<LiveController["peek"]>>>;

export class ShowMe {
  private readonly steps: DoneStep[] = [];
  private readonly unsure: { after: number; app: string; text: string }[] = [];
  private readonly texts: { field: string; text: string }[] = [];
  private queue: Promise<void> = Promise.resolve();
  private off: (() => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  private keys = true;
  private app: string | undefined;
  /** Each app as it was after the last thing the user did there. */
  private readonly seen = new Map<string, Seen>();
  /** Fields the user was in, with what was in them before and what is in them now. */
  private readonly fields = new Map<string, Map<string, { was: string; now: string; el: Element }>>();
  private lastClick: { at: number; x: number; y: number; on: string } | undefined;
  /** The way through the menus so far. */
  private trail: string[] = [];
  private lastAct = 0;
  private readonly told = new Set<string>();

  constructor(
    private readonly controller: LiveController,
    private readonly helper: HelperApi,
  ) {}

  /** Watch from now on. `done`: the user chose Done in Fry's mark on the screen. */
  async start(done: () => void): Promise<void> {
    this.keys = await this.controller.beginShown(done);
    this.off = this.helper.onEvent((e) => {
      if (e.event === "user-click") this.next(() => this.click(e));
      else if (e.event === "user-key") this.next(() => this.key(e.keys));
    });
    // What is open now is what it was before.
    for (const a of await this.helper.apps()) if (a.windows.some((w) => w.active)) await this.look(a.name);
    this.timer = setInterval(() => this.next(() => this.poll()), POLL_MS);
    this.timer.unref?.();
  }

  /** The user is finished. `own`: the app they said so in, whose last steps were only that. */
  async stop(own?: string): Promise<Shown> {
    if (this.timer) clearInterval(this.timer);
    await this.queue;
    await this.flush().catch(() => {});
    this.off?.();
    await this.controller.endShown();
    while (own && this.steps.at(-1)?.app === own) this.steps.pop();
    this.dropOpenMenu();
    const unsure = this.unsure.filter((u) => u.app !== own || u.after < this.steps.length).map((u) => `${u.after === 0 ? "At the start" : `After step ${u.after}`}: ${u.text}`);
    return { steps: [...this.steps], unsure: [...new Set(unsure)], texts: this.texts.filter((t) => this.steps.some((s) => s.step && "text" in s.step && s.step.text === t.text)) };
  }

  /** One after another: what the second click did must not be taken for the first one's. */
  private next(does: () => Promise<void>): void {
    this.queue = this.queue.then(does).catch(() => {});
  }

  private add(app: string, step: LiveStep): void {
    this.steps.push({ app, step });
  }

  private note(app: string, text: string): void {
    this.unsure.push({ after: this.steps.length, app, text });
  }

  private async look(app: string): Promise<Seen | undefined> {
    const seen = await this.controller.peek(app).catch(() => undefined);
    if (seen) this.seen.set(app, seen);
    return seen;
  }

  /** What is typed, as it comes to stand in the field; and windows that come and go by themselves. */
  private async poll(): Promise<void> {
    const front = (await this.helper.apps()).find((a) => a.windows.some((w) => w.active) && !DESKTOP.test(a.name));
    if (!front) return;
    const before = this.seen.get(front.name);
    if (this.app !== front.name) {
      await this.flush();
      this.app = front.name;
    }
    const now = await this.look(front.name);
    if (!now) return;
    this.watchFields(front.name, now, before);
    // Without keys, a window that came with no click was most likely a key.
    if (!this.keys && before && Date.now() - this.lastAct > 1500) {
      const fresh = now.windows.filter((w) => w.title && !before.windows.some((b) => b.title === w.title));
      const gone = before.windows.filter((w) => w.title && !now.windows.some((n) => n.title === w.title));
      // A window that only changed its title is neither.
      if (fresh.length !== gone.length) {
        await this.flush();
        const words = fresh.length > 0 ? `the window "${fresh[0]!.title}" opened` : `the window "${gone[0]!.title}" closed`;
        this.note(front.name, `${words} without a click. If you pressed a key there, such as Enter or Ctrl+S, it is missing here.`);
      }
    }
  }

  private watchFields(app: string, now: Seen, before: Seen | undefined): void {
    const mine = this.fields.get(app) ?? new Map<string, { was: string; now: string; el: Element }>();
    this.fields.set(app, mine);
    for (const [ref, f] of mine) {
      const el = now.elements.get(ref);
      // Emptied by the app, as a chat does once it is sent: what was typed is what counts.
      if (el && (el.text ?? "") !== "") f.now = el.text ?? "";
      if (el) f.el = el;
    }
    for (const el of now.elements.values()) {
      if (!el.editable || el.password || !el.states.includes("focused") || mine.has(el.ref)) continue;
      // An empty field has no text at all.
      const was = (before?.elements.get(el.ref) ?? el).text ?? "";
      mine.set(el.ref, { was, now: el.text ?? "", el });
    }
  }

  /** The texts that were filled in since the last step, as steps. */
  private async flush(): Promise<void> {
    for (const [app, mine] of this.fields) {
      if (![...mine.values()].length) continue;
      const now = await this.look(app);
      if (now) this.watchFields(app, now, undefined);
      for (const [ref, f] of mine) {
        if (f.now === f.was) continue;
        const text = f.el.more ? ((await this.helper.act({ app, path: f.el.path, role: f.el.role, name: f.el.name, action: "read" }).catch(() => undefined))?.text ?? f.now) : f.now;
        const find = describeElement(f.el, (now?.elements ?? new Map([[ref, f.el]])).values());
        const last = this.steps.at(-1);
        // Typed on in the same field: one step.
        if (last?.app === app && last.step?.do === "set" && "find" in last.step && JSON.stringify(last.step.find) === JSON.stringify(find)) this.steps.pop();
        this.dropOpenMenu();
        this.trail = [];
        this.add(app, { do: "set", find, text });
        this.texts.push({ field: f.el.name || f.el.role, text });
        this.lastAct = Date.now();
      }
      mine.clear();
      if (now) this.watchFields(app, now, undefined);
    }
  }

  /** A menu that was opened and closed again leads nowhere. */
  private dropOpenMenu(): void {
    const last = this.steps.at(-1);
    if (last?.step?.do === "menu" && this.trail.length === 1 && last.step.path === this.trail[0]) this.steps.pop();
  }

  private once(key: string, app: string, text: string): void {
    if (this.told.has(key)) return;
    this.told.add(key);
    this.note(app, text);
  }

  private async click(e: Click): Promise<void> {
    if (!e.app || DESKTOP.test(e.app)) return;
    await this.flush();
    this.lastAct = Date.now();
    this.app = e.app;
    // Fry's own page, where the user started this or ends it.
    const before = this.seen.get(e.app) ?? (await this.look(e.app));
    if (!before || this.controller.hiddenTitle(e.window)) {
      this.once(`hidden ${e.app}`, e.app, `something was done in ${e.app}, which Fry may not see. It is not a part of this.`);
      return;
    }
    if (e.chain.some((c) => c.password)) {
      this.once(`password ${e.app}`, e.app, `there is a password field in ${e.app}. Fry never keeps or types a password: you do that yourself.`);
      return;
    }
    const now = Date.now();
    const on = JSON.stringify([e.app, e.chain[0]?.role, e.chain[0]?.name]);
    const double = this.lastClick !== undefined && this.lastClick.on === on && now - this.lastClick.at < DOUBLE_MS && Math.hypot(e.x - this.lastClick.x, e.y - this.lastClick.y) < 6;
    this.lastClick = double ? undefined : { at: now, x: e.x, y: e.y, on };
    if (e.button !== "left") {
      this.note(e.app, `a ${e.button} click${named(e) ? ` on "${named(e)}"` : ""} in ${e.app}. A routine goes through the app's menus instead.`);
      return;
    }
    const menu = this.menuPath(e);
    if (menu) {
      const last = this.steps.at(-1);
      if (last?.app === e.app && last.step?.do === "menu" && this.trail.length > 0 && (menu.join(">").startsWith(this.trail.join(">")) || this.trail.length === 1)) this.steps.pop();
      this.trail = menu;
      this.add(e.app, { do: "menu", path: menu.join(" > ") });
      await this.after(e.app, before);
      return;
    }
    this.dropOpenMenu();
    this.trail = [];
    const el = await this.find(e, before);
    if (double && el && this.steps.at(-1)?.app === e.app) {
      // A double click opens what the first one chose.
      this.add(e.app, { do: "key", keys: process.platform === "darwin" ? "cmd+o" : "return" });
      await this.after(e.app, before);
      return;
    }
    if (!el) {
      const name = named(e);
      if (name === undefined || !e.chain[0]) {
        this.note(e.app, `a click on something without a name in ${e.app}. Fry cannot find it again.`);
        await this.after(e.app, before);
        return;
      }
      const hit = e.chain.find((c) => c.name)!;
      this.add(e.app, { do: "click", find: { role: hit.role, name: hit.name } });
      await this.after(e.app, before);
      return;
    }
    // Being in a field is not a step: what comes to stand in it is.
    if (el.editable) {
      await this.after(e.app, before);
      return;
    }
    const find = describeElement(el, before.elements.values());
    const seen = await this.after(e.app, before);
    if (sameKind(el.role, "check box") || el.role === "toggle button") {
      const state = seen?.elements.get(el.ref) ?? (await this.look(e.app))?.elements.get(el.ref);
      const on = (x: Element) => x.states.includes("checked") || x.states.includes("pressed");
      this.add(e.app, { do: "toggle", find, on: state ? on(state) : !on(el) });
    } else if (/^(list item|tree item|table cell|page tab)$/.test(el.role)) this.add(e.app, { do: "select", find });
    else this.add(e.app, { do: "click", find });
  }

  private async key(keys: string): Promise<void> {
    const app = (await this.helper.apps()).find((a) => a.windows.some((w) => w.active))?.name ?? this.app;
    if (!app || DESKTOP.test(app)) return;
    const seen = this.seen.get(app);
    const focus = [...(seen?.elements.values() ?? [])].find((x) => x.states.includes("focused"));
    if (focus?.password) return;
    await this.flush();
    const last = this.steps.at(-1);
    // A new line is a part of the text it stands in.
    if (keys === "return" && last?.step?.do === "set" && /\n/.test(last.step.text ?? "")) return;
    this.dropOpenMenu();
    this.trail = [];
    this.lastAct = Date.now();
    this.add(app, { do: "key", keys });
    await this.after(app, seen);
  }

  private async after(app: string, before: Seen | undefined): Promise<Seen | undefined> {
    await this.helper.settle(app, 120).catch(() => {});
    const now = await this.look(app);
    // A quick typist is in the field already: what counts is what was in it before.
    if (now) this.watchFields(app, now, before);
    return now;
  }

  /** "File > Export > PDF", when the click was in a menu. */
  private menuPath(e: Click): string[] | undefined {
    const isMenu = (role: string) => sameKind(role, "menu item");
    const at = e.chain.findIndex((c) => isMenu(c.role) && c.name);
    // Only something inside the entry itself may be before it.
    if (at < 0 || at > 3) return undefined;
    const names = e.chain.slice(at).filter((c) => isMenu(c.role) && c.name).map((c) => c.name).reverse();
    const top = e.chain.some((c) => c.role === "menu bar");
    if (names.length > 1 || top) return names;
    // Some systems show each menu in a window of its own: it goes on from the one before.
    return this.trail.length > 0 ? [...this.trail, names[0]!] : undefined;
  }

  /** The element that was pressed: by its place in the app, else by its name, and where it is on the screen. */
  private async find(e: Click, seen: Seen): Promise<Element | undefined> {
    const all = [...seen.elements.values()];
    const useful = (x: Element) => x.name !== "" && (x.actions.length > 0 || x.editable || /^(list item|tree item|table cell|page tab|icon|link)$/.test(x.role));
    for (const c of e.chain) {
      if (!c.path) break;
      const el = all.find((x) => x.path.length === c.path!.length && x.path.every((n, i) => n === c.path![i]));
      if (el && useful(el)) return el;
    }
    for (const c of e.chain) {
      if (!c.name) continue;
      const fits = all.filter((x) => useful(x) && (plainName(x.name) === plainName(c.name) ? sameKind(x.role, c.role) || c.role === "label" : /row|item/.test(x.role) && plainName(x.name).startsWith(plainName(c.name))));
      if (fits.length === 1) return fits[0];
      for (const x of fits.slice(0, 12)) {
        const r = (await this.helper.bounds({ app: e.app, path: x.path, role: x.role, name: x.name }).catch(() => undefined))?.screen;
        if (r && e.x >= r[0] && e.y >= r[1] && e.x <= r[0] + r[2] && e.y <= r[1] + r[3]) return x;
      }
    }
    return undefined;
  }
}

const named = (e: Click): string | undefined => e.chain.find((c) => c.name && !/^(panel|filler|scroll pane|split pane|frame)$/.test(c.role))?.name;
