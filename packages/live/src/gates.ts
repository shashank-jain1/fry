import type { Element } from "./tree.js";

/**
 * Review gates and blackout rules (Phase 8 §10): what Fry always asks about, and what it never
 * reads. Plain functions, so the lists are tested on their own.
 */

/** Words that make pressing an element irreversible, with why, in the order they are checked. */
const GATED: [RegExp, string][] = [
  [/\b(send|post|publish|reply( all)?|tweet|share|submit (order|payment))\b/i, "it sends or publishes something"],
  [/\b(delete|remove|erase|discard|destroy|wipe|empty (the )?trash|move to (the )?trash|uninstall|format)\b/i, "it deletes something"],
  [/\b(pay|buy|purchase|order|check ?out|subscribe|donate|transfer|place order|confirm payment)\b/i, "it spends money"],
  [/\b(install|update (the )?system|upgrade|sign out|log ?out|shut ?down|restart|reboot|power off)\b/i, "it changes the system or ends the session"],
  [/\b(security|privacy|firewall|password|passkey|two-factor|2fa|encryption|permissions?)\b/i, "it changes security settings"],
];

/** Roles that press, toggle or pick: names on other roles (a folder, a heading) are not actions. */
const PRESSABLE = new Set(["push button", "button", "toggle button", "menu item", "check menu item", "radio menu item", "link", "check box", "radio button", "switch", "page tab", "list item", "table cell", "tree item", "icon"]);

/** Names that contain a gated word but are not actions: "Sender", "Deleted Items", "Posts". */
const NOT_ACTIONS = /^(sender|senders|deleted( items)?|sent( items| mail)?|drafts?|posts?|orders?|purchases?|installed|updates?|subscriptions?|privacy policy|security( and privacy)?|trash|removed)$/i;

/** Why pressing this element is gated, or undefined. */
export function gateForElement(el: Pick<Element, "role" | "name">, windowTitle = ""): string | undefined {
  if (!PRESSABLE.has(el.role)) return undefined;
  const name = el.name.trim();
  if (!name || NOT_ACTIONS.test(name)) return undefined;
  // Settings pages: anything pressed in a security or privacy window is gated.
  if (/\b(security|privacy|users|online accounts|passwords)\b/i.test(windowTitle) && el.role !== "page tab") return "it changes security settings";
  for (const [re, why] of GATED) if (re.test(name)) return why;
  return undefined;
}

/** Why a key combination is gated where focus is, or undefined. */
export function gateForKeys(combo: string, focus?: Pick<Element, "role" | "name" | "window">, appName = ""): string | undefined {
  const keys = combo.toLowerCase().replace(/\s+/g, "");
  if (/(^|\+)delete$/.test(keys) && focus && /list|table|tree|icon|layered pane|canvas/.test(focus.role)) return "it deletes the selection";
  if (/(^|\+)delete$/.test(keys) && keys.includes("shift")) return "it deletes for good";
  // macOS: Command-Delete moves the selection to the Trash, in the Finder wherever focus is.
  if (/^(cmd|command|super|meta)\+(option\+|alt\+|shift\+)*(delete|backspace)$/.test(keys) && (/finder/i.test(appName) || !focus || !/text|entry/.test(focus.role))) return "it deletes the selection";
  if (/^(cmd|command|super|meta)\+shift\+d$/.test(keys) && /mail/i.test(appName)) return "it sends a message";
  if (/^(cmd|command|super|meta)\+(shift|option|alt)\+q$|^(cmd|command|super|meta)\+(shift|option|alt)\+(shift|option|alt)\+q$/.test(keys)) return "it changes the system or ends the session";
  if (/^(return|enter)$/.test(keys) && /^messages$/i.test(appName) && (!focus || /text|entry/.test(focus.role))) return "it sends a message";
  if (/^(ctrl|cmd|command|super|meta)\+(return|enter)$/.test(keys) && /mail|messages|thunderbird|evolution|geary|slack|discord|telegram|signal|teams|chat|whatsapp/i.test(`${appName} ${focus?.window ?? ""}`)) return "it sends a message";
  return undefined;
}

/** Apps that are never read or captured (§10). Matched against the app's name, lower case. */
export const BUILTIN_BLACKOUT = ["keepassxc", "keepass", "bitwarden", "1password", "proton pass", "protonpass", "seahorse", "gnome-keyring", "kwalletmanager", "enpass", "nordpass", "dashlane", "lastpass", "keychain access", "passwords"];

/** The same apps by macOS bundle id: names are translated there, ids are not. */
export const BUILTIN_BLACKOUT_IDS = ["com.apple.passwords", "com.apple.keychainaccess", "com.1password.", "com.agilebits.", "com.bitwarden.", "org.keepassxc.", "in.sinew.enpass", "com.dashlane.", "com.lastpass.", "com.nordpass.", "me.proton.pass", "com.apple.securityagent"];

export interface Blackout {
  /** App names (or parts of names), lower case. */
  apps: string[];
  /** Regular expressions for window titles. */
  titles: RegExp[];
}

export function blackout(config: { apps?: string[]; titles?: string[] } = {}): Blackout {
  return {
    apps: [...BUILTIN_BLACKOUT, ...(config.apps ?? []).map((a) => a.toLowerCase())],
    titles: (config.titles ?? []).map((t) => new RegExp(t, "i")),
  };
}

export function appBlackedOut(rules: Blackout, app: string, id?: string): boolean {
  const bundle = id?.toLowerCase();
  if (bundle && (BUILTIN_BLACKOUT_IDS.some((b) => bundle.startsWith(b)) || rules.apps.includes(bundle))) return true;
  const name = app.toLowerCase();
  return rules.apps.some((a) => name === a || name.includes(a));
}

export function titleBlackedOut(rules: Blackout, title: string): boolean {
  return rules.titles.some((re) => re.test(title));
}
