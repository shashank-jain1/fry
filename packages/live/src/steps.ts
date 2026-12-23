import type { LiveAction } from "./controller.js";
import { gateForDrop, gateForElement } from "./gates.js";
import type { Element } from "./tree.js";

/**
 * Steps whose target is only known while a batch runs (Phase 15 §4): an element by its name, a
 * way through menus, waiting, a step for each row, and a step only if something is there.
 */

/** An element by what it is called, for one that was not in the last look. */
export interface Find {
  name?: string;
  role?: string;
  /** The title of the window or dialog it is in. */
  window?: string;
  /** Which one, from 1, when several are alike. */
  nth?: number;
}

export type Expect = LiveAction["expect"];

export type LiveStep =
  | Exclude<LiveAction, { do: "drag" }>
  | { do: "click" | "set" | "type" | "toggle" | "select" | "scroll" | "read" | "focus" | "hover"; find: Find; text?: string; on?: boolean; expect?: Expect }
  /** Drop one element on another, or next to it in a list (`side`). */
  | { do: "drag"; ref?: string; find?: Find; to: string | Find; side?: "before" | "after"; expect?: Expect }
  | { do: "menu"; path: string; expect?: Expect }
  | { do: "file"; path: string; expect?: Expect }
  | { do: "wait_for"; appears?: Find; gone?: Find; ms?: number; expect?: Expect }
  /** `where`: only the rows with these words. */
  | { do: "each"; ref?: string; find?: Find; where?: string; steps: LiveStep[]; expect?: Expect }
  | { do: "if"; appears: Find; steps: LiveStep[]; expect?: Expect };

/** Most rows one `each` goes through. */
export const MAX_ROWS = 50;

/** Names for the same thing on different systems and toolkits. */
const KINDS: readonly (readonly string[])[] = [
  ["button", "push button", "toggle button"],
  ["text", "entry", "text field", "text box", "field", "text area"],
  ["check box", "checkbox", "switch", "toggle"],
  ["menu item", "check menu item", "radio menu item", "menu"],
  ["page tab", "tab"],
  ["list item", "row", "table row", "tree item", "table cell"],
  ["combo box", "dropdown", "popup button"],
  ["link", "hyperlink"],
];

export function sameKind(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x === y || KINDS.some((k) => k.includes(x) && k.includes(y));
}

/** A name as it is compared: without the dots, underlines and colons that toolkits add. */
export const plainName = (name: string): string => name.replace(/…|\.\.\.$/g, "").replace(/[_&](?=\w)/g, (c) => (c === "&" ? "" : c)).replace(/\s*:\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase();

/** The elements that fit best: the exact name before the start of a name before a part of it. */
export function matches(elements: Iterable<Element>, find: Find): Element[] {
  let all = [...elements];
  if (find.window !== undefined) all = all.filter((e) => plainName(e.window).includes(plainName(find.window!)));
  if (find.role !== undefined) all = all.filter((e) => sameKind(e.role, find.role!));
  if (find.name !== undefined) {
    const want = plainName(find.name);
    const by = (fits: (name: string) => boolean) => all.filter((e) => fits(plainName(e.name)) || (!e.name && e.text !== undefined && fits(plainName(e.text))));
    const ranked = [by((n) => n === want), by((n) => n.startsWith(want)), by((n) => n.includes(want))].find((l) => l.length > 0) ?? [];
    all = ranked;
    // A label beside its field, or a button's own label, has the same name as what it belongs to.
    if (all.length > 1 && all.some((e) => usable(e))) all = all.filter(usable);
  }
  return find.nth !== undefined ? all.slice(find.nth - 1, find.nth) : all;
}

const usable = (e: Element): boolean => e.role !== "label" && e.role !== "heading" && (e.actions.length > 0 || e.editable || !/^(static|image|icon|paragraph)$/.test(e.role));

export function findText(f: Find): string {
  return `${f.nth && f.nth > 1 ? `${ordinal(f.nth)} ` : ""}${f.role ?? (f.name !== undefined ? "" : "element")}${f.name !== undefined ? `${f.role ? " " : ""}"${f.name}"` : ""}${f.window ? ` in "${f.window}"` : ""}`;
}

const ordinal = (n: number) => `${n}${n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"}`;

/** What to say when nothing fits: the names that come closest. */
export function nearest(elements: Iterable<Element>, find: Find): string[] {
  const words = new Set(plainName(find.name ?? "").split(" ").filter((w) => w.length > 2));
  return [...elements]
    .filter((e) => e.name && (find.role === undefined || sameKind(e.role, find.role)))
    .map((e) => ({ e, score: plainName(e.name).split(" ").filter((w) => words.has(w)).length + (find.role !== undefined ? 0.5 : 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ e }) => `${e.ref} ${e.role} "${e.name}"`);
}

/** The way through menus: "File > Export > PDF". */
export function menuPath(path: string): string[] {
  return path.split(/\s*[>›→|]\s*/).map((p) => p.trim()).filter(Boolean);
}

const under = (path: readonly number[], parent: readonly number[]) => path.length > parent.length && parent.every((n, i) => path[i] === n);

/** Whether an element is in another. */
export const inside = (e: Element, parent: Element): boolean => e.app === parent.app && under(e.path, parent.path);

/** The rows of a list, table or tree: what lies directly in it, with everything in each. */
export function rowsOf(elements: Iterable<Element>, list: Element): Element[] {
  const all = [...elements].filter((e) => inside(e, list));
  const rows: Element[] = [];
  // An element with no other shown one between it and the list.
  for (const e of all) if (!all.some((o) => o !== e && inside(e, o))) rows.push(e);
  const named = rows.filter((e) => sameKind(e.role, "row"));
  if (named.length > 0 || all.length === 0) return named;
  // Rows without a name of their own are not in the tree: what is in each of them is.
  let at = list.path;
  for (;;) {
    const next = new Set(all.map((e) => e.path[at.length]));
    if (next.size > 1 || all.some((e) => e.path.length === at.length + 1)) break;
    at = [...at, all[0]!.path[at.length]!];
  }
  const groups = new Map<number, Element[]>();
  for (const e of all) groups.set(e.path[at.length]!, [...(groups.get(e.path[at.length]!) ?? []), e]);
  return [...groups].map(([i, parts]) => parts.find((e) => e.path.length === at.length + 1) ?? { ...parts[0]!, ref: `${list.ref} row ${i + 1}`, role: "row", name: "", text: undefined, actions: [], editable: false, path: [...at, i] } as unknown as Element);
}

/** All steps of a batch, also those within others. */
export function everyStep(steps: readonly LiveStep[]): LiveStep[] {
  return steps.flatMap((s) => (s && (s.do === "each" || s.do === "if") ? [s, ...everyStep(Array.isArray(s.steps) ? s.steps : [])] : [s]));
}

/** Why a step is asked about, as far as its own words tell before it runs. */
export function gateByName(step: LiveStep): string | undefined {
  if (step.do === "menu") {
    for (const name of menuPath(step.path)) {
      const why = gateForElement({ role: "menu item", name });
      if (why) return `"${name}" in the menu — ${why}`;
    }
    return undefined;
  }
  if (step.do === "drag") return typeof step.to === "object" ? gateForDrop(step.to, undefined) : undefined;
  if ("find" in step && step.find?.name && (step.do === "click" || step.do === "toggle" || step.do === "select")) {
    const why = gateForElement({ role: pressable(step.find.role), name: step.find.name }, step.find.window);
    if (why) return `${findText(step.find)} — ${why}`;
  }
  return undefined;
}

const pressable = (role: string | undefined) => (role === undefined || sameKind(role, "button") ? "button" : sameKind(role, "check box") ? "check box" : sameKind(role, "menu item") ? "menu item" : role);

/** A step in words. */
export function stepText(step: LiveStep, name: (ref: string) => string): string | undefined {
  const short = (t: string) => JSON.stringify(t.length > 60 ? `${t.slice(0, 60)}…` : t);
  switch (step.do) {
    case "menu":
      return `choose ${menuPath(step.path).join(" › ")}`;
    case "file":
      return `choose the file ${step.path}`;
    case "wait_for":
      return step.appears ? `wait for ${findText(step.appears)}` : `wait until ${findText(step.gone ?? {})} is gone`;
    case "each":
      return `for each row of ${step.find ? findText(step.find) : name(step.ref ?? "")}${step.where ? ` with "${step.where}"` : ""}: ${(step.steps ?? []).map((s) => stepText(s, name) ?? s.do).join(", ")}`;
    case "if":
      return `if there is ${findText(step.appears ?? {})}: ${(step.steps ?? []).map((s) => stepText(s, name) ?? s.do).join(", ")}`;
  }
  if (step.do === "drag") {
    const one = (x: string | Find | undefined) => (typeof x === "object" ? findText(x) : name(x ?? ""));
    return `drag ${one(step.find ?? step.ref)} ${step.side ?? "onto"} ${one(step.to)}`;
  }
  if (!("find" in step) || !step.find) return undefined;
  const what = findText(step.find);
  switch (step.do) {
    case "click":
      return `press ${what}`;
    case "set":
      return `set ${what} to ${short(step.text ?? "")}`;
    case "type":
      return `type ${short(step.text ?? "")} into ${what}`;
    case "toggle":
      return `turn ${what} ${step.on === false ? "off" : "on"}`;
    default:
      return `${step.do === "scroll" ? "scroll to" : step.do} ${what}`;
  }
}
