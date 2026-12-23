/**
 * App-level key bindings (Phase 6 §5.2), read from `<configDir>/keybindings.json`:
 * `{ "bindings": { "app.interrupt": "escape", "app.cycleMode": "shift+tab" } }`.
 * The editor's own keys stay as pi-tui defines them.
 */
import { existsSync, readFileSync } from "node:fs";
import { type KeybindingsConfig as PiKeybindingsConfig, type KeyId, KeybindingsManager, matchesKey, setKeybindings, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";

export interface ActionInfo {
  description: string;
  /** Today's keys; [] for an action with no key until one is bound. */
  defaults: string[];
  /** The pi-tui binding the action drives (scrolling and search happen inside pi-tui's full screen). */
  pi?: keyof typeof TUI_KEYBINDINGS;
  /** Only in full-screen mode. */
  fullscreenOnly?: boolean;
}

export const ACTIONS = {
  "app.interrupt": { description: "interrupt the reply (work so far is kept); waiting messages come back to the input", defaults: ["escape"] },
  "app.sendNext": { description: "send the message after the current work, not in the middle of it (/next)", defaults: ["alt+n"] },
  "app.sendNow": { description: "send the message at once: a running command goes on in the background (/now)", defaults: [] },
  "app.takeBack": { description: "with an empty input, take back the last message that is still waiting", defaults: ["up"] },
  "app.cycleMode": { description: "cycle the permission mode", defaults: ["shift+tab"] },
  "app.quit": { description: "interrupt, clear the input, or press twice to quit; closes a picker", defaults: ["ctrl+c"] },
  "app.exit": { description: "quit when the input is empty", defaults: ["ctrl+d"] },
  "app.modelPicker": { description: "open the model picker (/model)", defaults: [] },
  "app.sessions": { description: "open a recent session (/sessions)", defaults: [] },
  "app.search": { description: "search the conversation", defaults: ["ctrl+shift+f"], pi: "tui.altScreen.search", fullscreenOnly: true },
  "app.scrollPageUp": { description: "scroll up a page", defaults: ["pageUp"], pi: "tui.altScreen.pageUp", fullscreenOnly: true },
  "app.scrollPageDown": { description: "scroll down a page", defaults: ["pageDown"], pi: "tui.altScreen.pageDown", fullscreenOnly: true },
  "app.scrollTop": { description: "scroll to the top", defaults: ["ctrl+home"], pi: "tui.altScreen.top", fullscreenOnly: true },
  "app.scrollBottom": { description: "scroll to the bottom and follow new output", defaults: ["ctrl+end"], pi: "tui.altScreen.bottom", fullscreenOnly: true },
  "app.toggleThinking": { description: "show or hide the model's thinking (/thinking)", defaults: [] },
  "app.helpers": { description: "show the helpers at work (/helpers)", defaults: [] },
  "app.todos": { description: "show the task list (/todos)", defaults: [] },
} as const satisfies Record<string, ActionInfo>;

export type AppAction = keyof typeof ACTIONS;

/** What keybindings.json holds. A key may be one string, a list, or null / "" / [] to unbind. */
export interface KeybindingsConfig {
  bindings?: Record<string, string | string[] | null>;
}

export interface ResolvedKeybindings {
  keys: Record<AppAction, string[]>;
  warnings: string[];
}

const MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;
const SPECIAL = new Set([
  "escape", "enter", "tab", "space", "backspace", "delete", "insert", "clear", "home", "end", "pageup", "pagedown", "up", "down", "left", "right",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
]);
const ALIASES: Record<string, string> = { esc: "escape", return: "enter", pgup: "pageup", pgdn: "pagedown", del: "delete", ins: "insert" };
const SYMBOLS = new Set([..."`-=[]\\;',./!@#$%^&*()_+|~{}:<>?"]);
const MODIFIER_ALIASES: Record<string, (typeof MODIFIERS)[number]> = { ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", option: "alt", meta: "alt", super: "super", cmd: "super" };

/**
 * A key as a canonical id ("ctrl+shift+f", "escape"), or undefined when it cannot be parsed.
 * Modifiers come in a fixed order so two spellings of one key compare equal.
 */
export function normalizeKey(spec: string): string | undefined {
  let rest = spec.trim().toLowerCase();
  if (!rest) return undefined;
  const mods = new Set<string>();
  for (;;) {
    const plus = rest.indexOf("+");
    if (plus <= 0 || plus === rest.length - 1) break;
    const mod = MODIFIER_ALIASES[rest.slice(0, plus)];
    if (!mod) break;
    if (mods.has(mod)) return undefined;
    mods.add(mod);
    rest = rest.slice(plus + 1);
  }
  const key = ALIASES[rest] ?? rest;
  const ok = SPECIAL.has(key) || /^[a-z0-9]$/.test(key) || (key.length === 1 && SYMBOLS.has(key));
  if (!ok) return undefined;
  return [...MODIFIERS.filter((m) => mods.has(m)), key].join("+");
}

/** How a key is shown in /keys and /help: "ctrl+shift+f", "pageUp". */
export function keyLabel(key: string): string {
  return key.replace(/pageup/, "pageUp").replace(/pagedown/, "pageDown");
}

/** Read keybindings.json. A missing file is no bindings; a broken one is a warning. */
export function loadKeybindings(path: string): { config: KeybindingsConfig; warnings: string[] } {
  if (!existsSync(path)) return { config: {}, warnings: [] };
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("expected an object");
    const config = data as KeybindingsConfig;
    if (config.bindings !== undefined && (typeof config.bindings !== "object" || config.bindings === null || Array.isArray(config.bindings))) {
      return { config: {}, warnings: [`${path}: "bindings" should be an object of action names to keys.`] };
    }
    return { config, warnings: [] };
  } catch (error) {
    return { config: {}, warnings: [`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}. Using the default keys.`] };
  }
}

/** Keys the editor and pickers use themselves: binding an app action to one takes it from them. */
function editorKeys(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, def] of Object.entries(TUI_KEYBINDINGS)) {
    if (!id.startsWith("tui.editor.") && !id.startsWith("tui.input.")) continue;
    const keys = Array.isArray(def.defaultKeys) ? def.defaultKeys : [def.defaultKeys];
    for (const k of keys as string[]) {
      const n = normalizeKey(k);
      if (n && !out.has(n)) out.set(n, (def as { description?: string }).description ?? id);
    }
  }
  return out;
}

/**
 * The defaults with the user's bindings applied. Unknown actions, keys that cannot be parsed
 * and two actions on one key are reported; a bad entry keeps that action's default.
 */
export function resolveKeybindings(config: KeybindingsConfig = {}, source = "keybindings.json"): ResolvedKeybindings {
  const keys = Object.fromEntries(Object.entries(ACTIONS).map(([a, info]) => [a, info.defaults.map((k) => normalizeKey(k)!)])) as Record<AppAction, string[]>;
  const warnings: string[] = [];
  const userSet = new Set<AppAction>();
  for (const [action, value] of Object.entries(config.bindings ?? {})) {
    if (!(action in ACTIONS)) {
      warnings.push(`${source}: unknown action "${action}". The actions are ${Object.keys(ACTIONS).join(", ")}.`);
      continue;
    }
    const list = value === null || value === "" ? [] : Array.isArray(value) ? value : [value];
    const parsed: string[] = [];
    let bad = false;
    for (const spec of list) {
      const key = typeof spec === "string" ? normalizeKey(spec) : undefined;
      if (!key) {
        warnings.push(`${source}: ${action} = ${JSON.stringify(spec)} is not a key (try "ctrl+g", "shift+tab", "escape", "pageUp"). Keeping ${describeKeys(keys[action as AppAction])}.`);
        bad = true;
        break;
      }
      if (!parsed.includes(key)) parsed.push(key);
    }
    if (bad) continue;
    keys[action as AppAction] = parsed;
    userSet.add(action as AppAction);
  }
  // Two actions on one key: the first in the list wins, so say which.
  const owner = new Map<string, AppAction>();
  for (const action of Object.keys(ACTIONS) as AppAction[]) {
    for (const key of keys[action]) {
      const other = owner.get(key);
      if (other) warnings.push(`${source}: ${keyLabel(key)} is bound to both ${other} and ${action}; ${other} gets it.`);
      else owner.set(key, action);
    }
  }
  const editor = editorKeys();
  for (const action of userSet) {
    const defaults: readonly string[] = ACTIONS[action].defaults.map((k) => normalizeKey(k)!);
    for (const key of keys[action]) {
      if (defaults.includes(key)) continue;
      const what = editor.get(key);
      if (what) warnings.push(`${source}: ${keyLabel(key)} for ${action} is also the editor's key for "${what}"; ${action} takes it.`);
    }
  }
  return { keys, warnings };
}

function describeKeys(keys: string[]): string {
  return keys.length === 0 ? "no key" : keys.map(keyLabel).join(" or ");
}

/** Matches key presses against resolved bindings, and hands scrolling and search keys to pi-tui. */
export class KeyMap {
  constructor(readonly resolved: ResolvedKeybindings) {}

  matches(data: string, action: AppAction): boolean {
    return this.resolved.keys[action].some((k) => matchesKey(data, k as KeyId));
  }

  keys(action: AppAction): string[] {
    return this.resolved.keys[action];
  }

  /** "esc", "ctrl+c", or "unbound": for /keys and /help. */
  label(action: AppAction): string {
    const keys = this.resolved.keys[action];
    return keys.length === 0 ? "unbound" : keys.map((k) => (k === "escape" ? "esc" : keyLabel(k))).join(", ");
  }

  /**
   * Point pi-tui's full-screen scrolling and search at the bound keys. pi-tui keeps one
   * process-wide registry, so this replaces it with the defaults plus these keys.
   */
  installScrollKeys(): void {
    const overrides: PiKeybindingsConfig = {};
    for (const [action, info] of Object.entries(ACTIONS) as [AppAction, ActionInfo][]) {
      if (info.pi) overrides[info.pi] = this.resolved.keys[action] as KeyId[];
    }
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, overrides));
  }
}
