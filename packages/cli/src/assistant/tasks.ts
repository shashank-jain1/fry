import { normalizeSpeech } from "@fry/live";
import { alike } from "./sounds.js";

/**
 * What people ask a computer to do, in the ways they say it, and how each system does it. This is
 * what lets Fry know "clothes this tab" from the sound of it, and do it without a model: the same
 * request means the same thing on every system, but the keys differ.
 *
 * Only what can be undone or harms nothing is here. What deletes, sends, installs or ends something
 * goes to the model and its questions.
 */

export type TaskDo = { keys: string } | { open: string };
type System = "mac" | "win" | "linux";

export interface Task {
  id: string;
  /** Ways to say it; the first is its name. */
  say: string[];
  mac?: TaskDo;
  win?: TaskDo;
  linux?: TaskDo;
}

const keys = (mac: string | undefined, win: string | undefined, linux = win) => ({ ...(mac ? { mac: { keys: mac } } : {}), ...(win ? { win: { keys: win } } : {}), ...(linux ? { linux: { keys: linux } } : {}) });
const open = (mac: string | undefined, win: string | undefined, linux?: string) => ({ ...(mac ? { mac: { open: mac } } : {}), ...(win ? { win: { open: win } } : {}), ...(linux ? { linux: { open: linux } } : {}) });
const pane = (id: string) => `x-apple.systempreferences:${id}`;

export const TASKS: readonly Task[] = [
  // ── tabs and windows ──
  { id: "new-tab", say: ["open a new tab", "new tab", "make a new tab", "another tab"], ...keys("cmd+t", "ctrl+t") },
  { id: "close-tab", say: ["close this tab", "close the tab", "close tab", "close the current tab"], ...keys("cmd+w", "ctrl+w") },
  { id: "reopen-tab", say: ["reopen the last tab", "reopen the closed tab", "bring back the last tab", "undo close tab"], ...keys("cmd+shift+t", "ctrl+shift+t") },
  { id: "next-tab", say: ["next tab", "go to the next tab", "switch to the next tab"], ...keys("ctrl+tab", "ctrl+tab") },
  { id: "previous-tab", say: ["previous tab", "go to the previous tab", "last tab", "go back a tab"], ...keys("ctrl+shift+tab", "ctrl+shift+tab") },
  { id: "new-window", say: ["open a new window", "new window", "another window"], ...keys("cmd+n", "ctrl+n") },
  { id: "minimize", say: ["minimize this window", "minimize the window", "minimize", "minimize this", "hide this window"], ...keys("cmd+m", "win+down", "super+h") },
  { id: "full-screen", say: ["full screen", "make it full screen", "go full screen", "make this full screen", "exit full screen", "leave full screen"], ...keys("ctrl+cmd+f", "f11") },
  { id: "switch-app", say: ["switch app", "switch to the last app", "go to the previous app", "switch windows", "go back to the other app"], ...keys("cmd+tab", "alt+tab") },
  { id: "show-desktop", say: ["show the desktop", "show me the desktop", "show desktop", "go to the desktop", "hide all windows"], ...keys("fn+f11", "win+d", "super+d") },
  { id: "all-windows", say: ["show all windows", "show me all windows", "show open windows", "mission control", "task view"], ...keys("ctrl+up", "win+tab", "super+s") },
  // ── pages ──
  { id: "refresh", say: ["refresh the page", "refresh", "reload the page", "reload", "refresh this"], ...keys("cmd+r", "ctrl+r") },
  { id: "back", say: ["go back", "back", "previous page", "go back a page"], ...keys("cmd+[", "alt+left") },
  { id: "forward", say: ["go forward", "forward", "next page", "go forward a page"], ...keys("cmd+]", "alt+right") },
  { id: "scroll-down", say: ["scroll down", "page down", "scroll down a bit", "go down", "scroll further down"], ...keys("pagedown", "pagedown") },
  { id: "scroll-up", say: ["scroll up", "page up", "scroll up a bit", "go up", "scroll back up"], ...keys("pageup", "pageup") },
  { id: "top", say: ["scroll to the top", "go to the top", "back to the top", "top of the page"], ...keys("cmd+up", "ctrl+home") },
  { id: "bottom", say: ["scroll to the bottom", "go to the bottom", "bottom of the page", "scroll to the end"], ...keys("cmd+down", "ctrl+end") },
  { id: "zoom-in", say: ["zoom in", "make it bigger", "make the text bigger", "bigger text"], ...keys("cmd+plus", "ctrl+plus") },
  { id: "zoom-out", say: ["zoom out", "make it smaller", "make the text smaller", "smaller text"], ...keys("cmd+minus", "ctrl+minus") },
  { id: "find", say: ["find on this page", "find on the page", "search this page", "find in page"], ...keys("cmd+f", "ctrl+f") },
  // ── editing ──
  { id: "copy", say: ["copy this", "copy that", "copy", "copy it"], ...keys("cmd+c", "ctrl+c") },
  { id: "paste", say: ["paste", "paste it", "paste that", "paste here", "paste it here"], ...keys("cmd+v", "ctrl+v") },
  { id: "select-all", say: ["select all", "select everything", "select all of it"], ...keys("cmd+a", "ctrl+a") },
  { id: "undo", say: ["undo", "undo that", "undo it", "undo the last thing"], ...keys("cmd+z", "ctrl+z") },
  { id: "redo", say: ["redo", "redo that", "redo it"], ...keys("cmd+shift+z", "ctrl+y", "ctrl+shift+z") },
  { id: "save", say: ["save this", "save the file", "save", "save it", "save the document"], ...keys("cmd+s", "ctrl+s") },
  // ── the screen ──
  { id: "screenshot", say: ["take a screenshot", "screenshot", "take a picture of the screen", "capture the screen", "take a screen shot"], ...keys("cmd+shift+3", "win+printscreen", "shift+printscreen") },
  { id: "screenshot-part", say: ["take a screenshot of part of the screen", "screenshot an area", "screenshot a part of the screen", "snip the screen"], ...keys("cmd+shift+4", "win+shift+s", "printscreen") },
  { id: "find-files", say: ["open spotlight", "open the search", "search my computer", "open the start menu"], ...keys("cmd+space", "win+s", "super+a") },
  // ── places ──
  { id: "downloads", say: ["open my downloads", "open downloads", "show my downloads", "open the downloads folder", "go to downloads"], ...open("~/Downloads", "~/Downloads", "~/Downloads") },
  { id: "documents", say: ["open my documents", "open documents", "show my documents", "open the documents folder"], ...open("~/Documents", "~/Documents", "~/Documents") },
  { id: "desktop-folder", say: ["open the desktop folder", "open my desktop folder", "open the files on my desktop"], ...open("~/Desktop", "~/Desktop", "~/Desktop") },
  { id: "home-folder", say: ["open my files", "open my home folder", "show my files", "open the file manager"], ...open("~", "~", "~") },
  // ── settings ──
  { id: "settings", say: ["open settings", "open the settings", "open system settings", "open system preferences", "open the control panel"], ...open("/System/Applications/System Settings.app", "ms-settings:", "settings:") },
  { id: "wifi", say: ["open wifi settings", "open the wifi settings", "show wifi networks", "open network settings", "connect to wifi"], ...open(pane("com.apple.wifi-settings-extension"), "ms-settings:network-wifi", "settings:wifi") },
  { id: "bluetooth", say: ["open bluetooth settings", "open bluetooth", "connect my headphones", "connect a bluetooth device"], ...open(pane("com.apple.BluetoothSettings"), "ms-settings:bluetooth", "settings:bluetooth") },
  { id: "sound", say: ["open sound settings", "open the sound settings", "change the speaker", "change the microphone"], ...open(pane("com.apple.Sound-Settings.extension"), "ms-settings:sound", "settings:sound") },
  { id: "display", say: ["open display settings", "open the display settings", "change the resolution", "open screen settings"], ...open(pane("com.apple.Displays-Settings.extension"), "ms-settings:display", "settings:display") },
  { id: "battery-settings", say: ["open battery settings", "open the battery settings", "open power settings"], ...open(pane("com.apple.Battery-Settings.extension"), "ms-settings:powersleep", "settings:power") },
  { id: "notifications", say: ["open notification settings", "open the notification settings", "change my notifications"], ...open(pane("com.apple.Notifications-Settings.extension"), "ms-settings:notifications", "settings:notifications") },
  { id: "appearance", say: ["open appearance settings", "change the theme", "open dark mode settings", "change to dark mode"], ...open(pane("com.apple.Appearance-Settings.extension"), "ms-settings:colors", "settings:background") },
  { id: "keyboard", say: ["open keyboard settings", "open the keyboard settings", "change my keyboard"], ...open(pane("com.apple.Keyboard-Settings.extension"), "ms-settings:typing", "settings:keyboard") },
  { id: "update", say: ["check for updates", "check for system updates", "open software update"], ...open(pane("com.apple.Software-Update-Settings.extension"), "ms-settings:windowsupdate") },
  { id: "storage", say: ["how much space is left", "open storage settings", "show my storage"], ...open(pane("com.apple.settings.Storage"), "ms-settings:storagesense") },
];

const SYSTEM: Partial<Record<NodeJS.Platform, System>> = { darwin: "mac", win32: "win", linux: "linux" };

export const systemName = (platform: NodeJS.Platform = process.platform) => ({ darwin: "a Mac", win32: "a Windows PC" })[platform as string] ?? "a Linux computer";

/** How this computer does a task; undefined when it has no single way. */
export function howTo(id: string, platform: NodeJS.Platform = process.platform): TaskDo | undefined {
  const system = SYSTEM[platform];
  return system && TASKS.find((t) => t.id === id)?.[system];
}

const FILLER = /^(?:please|can you|could you|would you|will you|i want you to|i want to|just|now|okay|ok|and|then) | (?:please|for me|now|right now|again|thanks|thank you)$/g;
const LITTLE = new Set(["the", "a", "an", "my", "this", "that", "it", "to", "of", "on", "me", "in"]);
/** Words that change what a sentence asks for: unlike a word misheard, they never pass. */
const MATTERS = new Set(["not", "don't", "never", "all", "every", "email", "mail", "message", "file", "delete", "send", "quit", "shut", "off", "for", "with", "and"]);

/** How well what was said fits a way to say it: words in order, little ones hardly counting, others by their sound. */
export function fits(said: string, way: string): number {
  const [a, b] = [said, way].map((s) => s.split(" ").filter(Boolean)) as [string[], string[]];
  const weight = (w: string) => (LITTLE.has(w) ? 0.15 : 1);
  // The best way to lay one over the other: a word may stand alone on either side, at its full cost.
  const rows = Array.from({ length: a.length + 1 }, () => new Float64Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const likeness = a[i] === b[j] ? 1 : LITTLE.has(a[i]!) !== LITTLE.has(b[j]!) || MATTERS.has(a[i]!) || MATTERS.has(b[j]!) ? 0 : alike(a[i]!, b[j]!);
      const pair = likeness < 0.6 ? 0 : likeness * (weight(a[i]!) + weight(b[j]!));
      rows[i]![j] = Math.max(rows[i + 1]![j]!, rows[i]![j + 1]!, pair + rows[i + 1]![j + 1]!);
    }
  }
  const total = [...a, ...b].reduce((n, w) => n + weight(w), 0);
  const apart = total === 0 ? 0 : rows[0]![0]! / total;
  // Words run together or taken apart: "mini mize", "screen shot".
  return Math.max(apart, a.some((w) => MATTERS.has(w)) !== b.some((w) => MATTERS.has(w)) ? 0 : alike(said, way) - 0.04);
}

/** The task that was asked for, also when some words were misheard; undefined when no single one stands out. */
export function findTask(text: string, platform: NodeJS.Platform = process.platform, least = 0.85): Task | undefined {
  let said = normalizeSpeech(text);
  for (let last = ""; last !== said; ) {
    last = said;
    said = said.replace(FILLER, "").trim();
  }
  if (!said || said.split(" ").length > 9) return undefined;
  const here = TASKS.filter((t) => howTo(t.id, platform));
  const exactly = here.find((t) => t.say.includes(said));
  if (exactly) return exactly;
  const scored = here.map((task) => ({ task, score: Math.max(...task.say.map((w) => fits(said, w))) })).sort((a, b) => b.score - a.score);
  const [first, second] = scored;
  if (!first || first.score < least) return undefined;
  return first.score === 1 || first.score - (second?.score ?? 0) > 0.04 ? first.task : undefined;
}
