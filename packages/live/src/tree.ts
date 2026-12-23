/**
 * The screen as the model reads it (Phase 8 §7.1): the helper's raw accessibility nodes turned
 * into short lines with stable references, with noise pruned and secrets hidden.
 */

export interface RawNode {
  path: number[];
  role: string;
  name: string;
  description?: string;
  states?: string[];
  actions?: string[];
  password?: boolean;
  editable?: boolean;
  text?: string;
  textLength?: number;
  value?: number;
  bounds?: [number, number, number, number];
  truncated?: boolean;
  children?: RawNode[];
}

export interface RawTree {
  app: string;
  pid: number;
  root: RawNode;
  truncated: boolean;
}

/** An element the model can name by reference. */
export interface Element {
  ref: string;
  app: string;
  path: number[];
  role: string;
  name: string;
  states: string[];
  actions: string[];
  editable: boolean;
  password: boolean;
  /** The title of the window it is in. */
  window: string;
  text?: string;
  /** The text is longer than what is here. */
  more?: boolean;
  value?: number;
  bounds?: [number, number, number, number];
}

export interface FormatOptions {
  /** Windows whose titles match are hidden, children and all. */
  hideWindow?: (title: string) => boolean;
  /** Marks an element that a review gate would stop at. */
  gated?: (element: Element) => boolean;
  maxLines?: number;
}

export interface Formatted {
  lines: string[];
  elements: Map<string, Element>;
  hiddenWindows: number;
  /** The windows and dialogs that are open and not hidden. */
  windows: { role: string; title: string; active: boolean }[];
}

const WINDOW_ROLES = new Set(["frame", "dialog", "window", "alert", "file chooser", "color chooser", "font chooser"]);
/** Containers that only group: shown only when named. */
const CONTAINERS = new Set(["filler", "panel", "grouping", "section", "scroll pane", "viewport", "layered pane", "redundant object", "unknown", "invalid", "root pane", "glass pane", "split pane", "box", "block quote", "form", "landmark", "internal frame", "option pane", "desktop frame", "", "client"]);
/** Roles worth showing even without a name. */
const STRUCTURE = new Set(["list", "list box", "table", "tree", "tree table", "menu bar", "tool bar", "tab list", "page tab list", "status bar", "combo box", "entry", "text", "spin button", "slider", "password text", "document frame", "document web", "terminal"]);
const INTERACTIVE_STATES = ["focused", "checked", "pressed", "selected", "expanded"];
const NAME_CHARS = 80;
const DEFAULT_MAX_LINES = 400;

/**
 * Stable references for one app: the same control keeps its `e<N>` across looks. An element is
 * keyed by its chain of roles and names from the app, plus its place among same-named siblings.
 */
export class RefTable {
  private readonly byKey = new Map<string, string>();
  private next = 1;

  private open = new Map<string, string>();
  private readonly known = new Map<string, string>();
  private windows = 0;

  constructor(private readonly prefix = "e") {}

  /**
   * One key for each window (role and title, with its place among equals), kept while it is open.
   * A single window that is gone while a single new one is there was renamed: an editor puts a star
   * in its title when the text changes, and nothing else in it is new.
   */
  keysFor(titles: string[]): Map<string, string> {
    const now = new Map<string, string>();
    for (const t of titles) if (this.open.has(t)) now.set(t, this.open.get(t)!);
    const gone = [...this.open].filter(([t]) => !now.has(t) && t.startsWith("frame:"));
    const fresh = titles.filter((t) => !now.has(t));
    if (gone.length === 1 && fresh.length === 1 && fresh[0]!.startsWith("frame:")) now.set(fresh[0]!, gone[0]![1]);
    else
      for (const t of fresh) {
        // One that was closed and is open again keeps its numbers.
        const old = this.known.get(t);
        now.set(t, old && ![...now.values()].includes(old) ? old : `window ${++this.windows}`);
      }
    for (const [t, key] of now) this.known.set(t, key);
    this.open = now;
    return now;
  }

  ref(key: string): string {
    let ref = this.byKey.get(key);
    if (!ref) {
      ref = `${this.prefix}${this.next++}`;
      this.byKey.set(key, ref);
    }
    return ref;
  }
}

function wraps(node: RawNode, role: string, name: string, levels: number): boolean {
  if (levels === 0) return false;
  return (node.children ?? []).some((c) => (c.role === role && c.name === name) || wraps(c, role, name, levels - 1));
}

export function formatTree(tree: RawTree, refs: RefTable, opts: FormatOptions = {}): Formatted {
  const lines: string[] = [];
  const elements = new Map<string, Element>();
  const max = opts.maxLines ?? DEFAULT_MAX_LINES;
  const windows: Formatted["windows"] = [];
  let hiddenWindows = 0;
  let dropped = 0;
  lines.push(`app ${quote(tree.app)}`);

  const visit = (node: RawNode, key: string, depth: number, window: string, parentName: string): void => {
    const role = node.role;
    if (WINDOW_ROLES.has(role) && depth <= 1) {
      if (opts.hideWindow?.(node.name)) {
        hiddenWindows++;
        lines.push(`${indent(depth)}window [hidden by a blackout rule]`);
        return;
      }
      const flags = (node.states ?? []).includes("active") ? " [active]" : "";
      windows.push({ role, title: node.name, active: flags !== "" });
      lines.push(`${indent(depth)}${role === "frame" ? "window" : role} ${quote(node.name)}${flags}`);
      children(node, key, depth + 1, node.name, node.name);
      return;
    }
    const named = node.name.trim().length > 0;
    const actions = node.actions ?? [];
    // A wrapper with no actions around an element of the same role and name a few levels down
    // (GTK 4 rows do this for switches) is shown as that element, the one that can be pressed.
    if (actions.length === 0 && named && wraps(node, role, node.name, 3)) {
      children(node, key, depth, window, parentName);
      return;
    }
    const keep = !(CONTAINERS.has(role) && !named) && !(role === "label" && node.name === parentName) && (named || actions.length > 0 || node.editable || node.password || node.text !== undefined || node.value !== undefined || STRUCTURE.has(role));
    if (!keep) {
      children(node, key, depth, window, parentName);
      return;
    }
    if (lines.length >= max) {
      dropped++;
      return;
    }
    const ref = refs.ref(key);
    const element: Element = {
      ref,
      app: tree.app,
      path: node.path,
      role,
      name: node.name,
      states: node.states ?? [],
      actions,
      editable: node.editable === true,
      password: node.password === true || role === "password text",
      window,
      ...(node.text !== undefined && !node.password ? { text: node.text, ...(node.textLength ? { more: true } : {}) } : {}),
      ...(node.value !== undefined ? { value: node.value } : {}),
      ...(node.bounds ? { bounds: node.bounds } : {}),
    };
    elements.set(ref, element);
    lines.push(`${indent(depth)}${ref} ${describe(element, node, opts.gated?.(element) === true)}`);
    // A button's own label repeats its name; its children are shown only when they add something.
    children(node, key, depth + 1, window, node.name);
  };

  const placed = (nodes: RawNode[]): [RawNode, string][] => {
    const seen = new Map<string, number>();
    return nodes.map((child) => {
      const base = `${child.role}:${child.name}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return [child, `${base}#${n}`];
    });
  };
  const top = placed(tree.root.children ?? []);
  const windowKeys = refs.keysFor(top.filter(([c]) => WINDOW_ROLES.has(c.role)).map(([, k]) => k));
  const children = (node: RawNode, key: string, depth: number, window: string, parentName: string): void => {
    for (const [child, own] of node === tree.root ? top : placed(node.children ?? [])) visit(child, `${key}/${(node === tree.root ? windowKeys.get(own) : undefined) ?? own}`, depth, window, parentName);
  };

  children(tree.root, tree.app, 1, "", tree.app);
  if (dropped > 0) lines.push(`  … ${dropped} more element${dropped === 1 ? "" : "s"} not shown. Act on what is shown, or look again after scrolling.`);
  if (tree.truncated) lines.push("  … the app has more elements than Fry reads at once.");
  return { lines, elements, hiddenWindows, windows };
}

function describe(el: Element, node: RawNode, gated: boolean): string {
  let out = `${el.role}${el.name ? ` ${quote(clip(el.name))}` : ""}`;
  if (el.password) out += " [password field]";
  else if (el.text !== undefined && (el.editable || el.role !== "label")) out += ` = ${quote(clip(el.text, 120))}${node.textLength ? ` (${node.textLength} characters)` : ""}`;
  if (el.value !== undefined) out += ` = ${round(el.value)}`;
  const flags: string[] = [];
  for (const s of INTERACTIVE_STATES) if (el.states.includes(s)) flags.push(s);
  if (el.editable && !el.password) flags.push("editable");
  if (el.actions.length > 0 && !el.states.includes("sensitive")) flags.push("disabled");
  if (gated) flags.push("gated");
  return flags.length > 0 ? `${out} [${flags.join(", ")}]` : out;
}

/** What changed between two looks at the same app: `+` added, `-` removed, `~` changed. */
export function diffLines(before: string[], after: string[]): string[] {
  const keyOf = (line: string) => {
    const m = /^\s*(e\d+) /.exec(line);
    return m ? m[1]! : `line:${line.trim()}`;
  };
  const prev = new Map(before.map((l) => [keyOf(l), l]));
  const next = new Map(after.map((l) => [keyOf(l), l]));
  const out: string[] = [];
  for (const [key, line] of next) {
    const old = prev.get(key);
    if (old === undefined) out.push(`+ ${line.trimStart()}`);
    else if (old !== line) out.push(`~ ${line.trimStart()}`);
  }
  for (const [key, line] of prev) if (!next.has(key)) out.push(`- ${line.trimStart()}`);
  return out;
}

function indent(depth: number): string {
  return "  ".repeat(Math.max(0, depth));
}

function quote(text: string): string {
  return JSON.stringify(text.replace(/\s+/g, " ").trim());
}

function clip(text: string, max = NAME_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function round(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}
