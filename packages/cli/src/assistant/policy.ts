import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isOneOf, language, line, normalizeSpeech } from "@fry/live";
import { commandSegments, editedPaths, isReadOnlyCommand, isReadOnlySegment, parseCommand, type PermissionRequest } from "@fry/core";

/**
 * What the assistant asks about before it acts; the user picks it in `fry hey setup` (Phase 10 §6).
 * - everything: each step that is more than looking
 * - changes: commands, and files that are already there
 * - risky: only sending, deleting, paying, installing, security, and commands not known to be harmless
 * - nothing: never. What no mode allows (Fry's hard floors) is still refused.
 */
export type AskAbout = "everything" | "changes" | "risky" | "nothing";
export const ASK_ABOUT: readonly AskAbout[] = ["everything", "changes", "risky", "nothing"];

/**
 * Whether the assistant may do this without asking. The session runs in ask mode, so every call
 * that changes something comes here. Whatever is not known to be harmless is asked aloud: the
 * model never decides what is risky.
 */
export function mayGoAhead(request: PermissionRequest, args: Record<string, unknown> | undefined, opts: { cwd: string; home?: string; ask?: AskAbout }): boolean {
  const ask = opts.ask ?? "risky";
  const home = opts.home ?? homedir();
  if (ask === "nothing") return true;
  // Sending, deleting, paying, installing, security, ending the session.
  if (request.gate) return false;
  switch (request.tool) {
    case "live_apps":
    case "live_look":
      return true;
    case "read":
    case "grep":
    case "glob":
      // Only what is outside the work folder comes here at all.
      return ordinaryPath(typeof args?.path === "string" ? args.path : ".", opts.cwd, home);
  }
  if (ask === "everything") return false;
  switch (request.tool) {
    case "pc":
      return true;
    case "live_act":
      return !runsCommands(args);
    case "live_routine":
      // Its risky steps, terminals included, are its gate. Keeping one is a rule for later: the user's to make.
      return args?.action === "run";
    case "write":
      return typeof args?.path === "string" && newOrdinaryFile(args.path, opts.cwd, home);
    case "edit":
      return ask === "risky" && editedPaths(args ?? {}).length > 0 && editedPaths(args ?? {}).every((p) => ownFile(p, opts.cwd, home));
    case "bash":
      return typeof args?.command === "string" && (ask === "risky" ? ordinaryCommand(args.command, opts.cwd, home) : isReadOnlyCommand(args.command) && ordinaryWords(args.command));
    case "web_fetch":
      return typeof args?.url === "string" && ordinaryAddress(args.url);
    default:
      return false;
  }
}

/** Where settings, keys and programs that start by themselves live. */
const PRIVATE_PART = /^(\..+|library|appdata|programdata)$/i;
const full = (path: string, cwd: string, home: string) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : isAbsolute(path) ? resolve(path) : resolve(cwd, path));

/** Whether a full path is the folder or in it. On another Windows drive, "relative" gives a full path. */
const inside = (folder: string, path: string) => {
  const rel = relative(folder, path);
  return !rel.startsWith("..") && !isAbsolute(rel);
};

/** A place that holds no keys, mail stores or settings. */
function ordinaryPath(path: string, cwd: string, home: string): boolean {
  const at = full(path, cwd, home);
  if (inside(cwd, at)) return true;
  // Only the part below the user's folder says what a place is: that folder itself may lie anywhere.
  if (inside(home, at)) return !relative(home, at).split(sep).some((p) => PRIVATE_PART.test(p));
  return !at.split(/[\\/]/).some((p) => PRIVATE_PART.test(p)) && !/^(\/(etc|private|proc|sys|root|var)|[a-z]:\\windows)([\\/]|$)/i.test(at);
}

/** Every word of a command that may be a path is an ordinary one. */
function ordinaryWords(command: string): boolean {
  return !commandSegments(command).some((s) => s.words.some((w) => /(^|[\\/=])(\.[^./\\]|library([\\/]|$)|appdata([\\/]|$))/i.test(w) || /^\/(etc|private|proc|sys|root|var)(\/|$)/.test(w)));
}

/** Lines of AppleScript that are known to be harmless. Anything else is asked about: a script can do all an app can. */
const APP = `(?:application|app) "[^"\\\\]+"`;
const SCRIPTS = [
  new RegExp(`^tell ${APP} to (?:activate|reopen|play|pause|playpause|stop|next track|previous track|back track)$`, "i"),
  new RegExp(`^tell ${APP} to (?:get )?(?:(?:name|artist|album) of current track|player state|sound volume)$`, "i"),
  new RegExp(`^tell ${APP} to set sound volume to \\d{1,3}$`, "i"),
  /^(?:output volume of \(?get volume settings\)?|get volume settings)$/i,
  /^set volume (?:output volume \d{1,3}|(?:with|without) output muted|output muted (?:true|false))$/i,
  /^display notification "[^"\\]*"(?: with title "[^"\\]*")?$/i,
  /^tell (?:application|app) "System Events" to tell appearance preferences to set dark mode to (?:not dark mode|true|false)$/i,
];

/**
 * A command that only reads, or uses programs known to be harmless as they are used here: opening,
 * playing, showing, making folders and copies. Programs not named here are asked about: a list of
 * the dangerous ones would always miss some.
 */
export function ordinaryCommand(command: string, cwd: string, home: string): boolean {
  const parsed = parseCommand(command);
  if (!parsed.complete || parsed.details.length === 0 || !ordinaryWords(command)) return false;
  // What a variable or a pattern in the middle of a path stands for is not known here.
  if (parsed.details.some((d) => d.words.some((w) => w.includes("$") || /[*?[{][^/]*\//.test(w) || (w.includes("/") && /[?[{]/.test(w))))) return false;
  // After a "cd", other words mean other places: only full paths are judged then.
  const moved = parsed.details.some((d) => d.words[0] === "cd");
  if (moved && parsed.details.some((d) => d.words.some((w) => w.split("/").includes("..")))) return false;
  const placed = (paths: string[]) => !moved || paths.every((p) => p.startsWith("/") || p.startsWith("~"));
  return parsed.details.every((d) => {
    if (d.redirectsOutput || d.substituted || d.hasSubstitution || d.input !== undefined) return false;
    const [name = "", ...args] = d.words;
    if (name !== "cd" && isReadOnlySegment(d.words)) return true;
    const plain = args.filter((a) => !a.startsWith("-"));
    // By its bare name, or where the system keeps its programs: "./say" is anybody's.
    switch (name.replace(/^(\/usr)?\/s?bin\/(?=[^/]+$)/, "")) {
      case "cd":
        return args.length === 1 && ordinaryPath(args[0]!, cwd, home) && inside(home, full(args[0]!, cwd, home));
      case "say":
        return !args.some((a) => /^(-o|--output|-f|--input|-n|--network)/.test(a));
      case "wpctl":
        return /^(status|get-volume|set-volume|set-mute|inspect)$/.test(args[0] ?? "");
      case "pactl":
        return /^(info|list|get-.*|set-(sink|source)-(volume|mute))$/.test(args[0] ?? "");
      case "sleep":
      case "afplay":
      case "notify-send":
      case "playerctl":
      case "brightness":
      case "brightnessctl":
      case "mdfind":
      case "mdls":
      case "sw_vers":
      case "system_profiler":
      case "ps":
        return true;
      case "pmset":
        return args[0] === "-g";
      case "defaults":
        return args[0] === "read";
      case "gsettings":
        return args[0] === "get" || (args[0] === "set" && args[1] === "org.gnome.desktop.interface");
      case "mkdir":
      case "touch":
        return placed(plain) && plain.every((p) => ownFile(p, cwd, home));
      case "cp":
      case "mv":
        return placed(plain) && movesSafely(args, cwd, home);
      case "open":
      case "xdg-open":
        return !moved && opensOrdinary(args, cwd, home);
      case "osascript":
        return args.length > 0 && args.every((a, i) => (i % 2 === 0 ? a === "-e" : SCRIPTS.some((s) => s.test(a.trim()))) && args.length % 2 === 0);
      default:
        return false;
    }
  });
}

/** `open` with an app, a web address, or a file that is not a program. */
function opensOrdinary(args: string[], cwd: string, home: string): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-a" || a === "-b") {
      // What is opened with a terminal or a script editor may run.
      if (TERMINALS.test(args[++i] ?? "") && args.length > 2) return false;
    } else if (/^-[ngR]+$/.test(a)) continue;
    else if (a.startsWith("-")) return false;
    else if (/^[a-z][a-z0-9+.-]*:/i.test(a)) {
      if (!ordinaryAddress(a)) return false;
    } else if (!ordinaryPath(a, cwd, home) || RUNS.test(a) || STARTS.test(a.replace(/\/$/, "")) !== /^\/(system\/)?applications\/[^/]+(\/utilities\/[^/]+)?\.app\/?$/i.test(a)) return false;
  }
  return args.length > 0;
}

/** Copying or moving the user's own files to where nothing is overwritten. */
function movesSafely(args: string[], cwd: string, home: string): boolean {
  if (args.some((a) => a.startsWith("-") && !/^-[nvRrpa]+$/.test(a))) return false;
  const paths = args.filter((a) => !a.startsWith("-"));
  if (paths.length < 2 || paths.some((p) => /[*?[\]{}]/.test(p) || !ownFile(p, cwd, home))) return false;
  const to = full(paths.at(-1)!, cwd, home);
  const folder = existsSync(to) && statSync(to).isDirectory();
  if (!folder) return paths.length === 2 && !existsSync(to);
  return paths.slice(0, -1).every((p) => !existsSync(join(to, basename(full(p, cwd, home)))));
}

/** Apps that run what is typed in them. */
export const TERMINALS = /\b(terminal|console|konsole|ptyxis|kitty|alacritty|wezterm|ghostty|iterm2?|warp|tilix|terminator|xterm|hyper|powershell|pwsh|command prompt|cmd|bash|wsl|ubuntu|run dialog|windows command processor|script editor|automator|registry editor)\b/i;
/** Keys that open a place to type a command: Run on Windows and GNOME, an editor's own terminal. */
const RUN_KEYS = /^((win|super|meta|cmd|command)\+r|alt\+f2|ctrl\+(shift\+)?[`~]|ctrl\+alt\+t|(win|super|meta)\+x)$/i;

/** Typing into a terminal is running a command, and those are asked about. */
export function runsCommands(args: Record<string, unknown> | undefined): boolean {
  // Steps within steps (each, if) count like any other.
  const flat = (all: unknown): unknown[] => (Array.isArray(all) ? all.flatMap((a) => [a, ...flat((a as { steps?: unknown } | null)?.steps)]) : []);
  const actions = flat(args?.actions);
  const typed = actions.some((a) => {
    const step = a as { do?: unknown; keys?: unknown } | null;
    if (step?.do === "key" && typeof step.keys === "string" && RUN_KEYS.test(step.keys.replace(/\s+/g, ""))) return true;
    return (step?.do === "type" || step?.do === "set" || step?.do === "key") && typeof args?.app === "string" && (TERMINALS.test(args.app) || /^run$/i.test(args.app));
  });
  // Windows' Run box belongs to the Explorer, so keys alone tell; what cannot be read is asked about.
  return typed || !Array.isArray(args?.actions) || typeof args?.app !== "string";
}

/** Files that start something when they are opened, or by themselves. */
const STARTS = /\.(app|command|desktop|bat|cmd|exe|msi|ps1|vbs|lnk|scpt|scptd|workflow|shortcut|service|plist|pkg|dmg|jar|sh|terminal|webloc|url|inetloc)$/i;

/** Files that some program would run when they are opened. */
const RUNS = /\.(pyw?|rb|pl|php|js|jse|mjs|wsf|hta|reg|scr|com|msc|appimage|run|deb|rpm|mobileconfig|prefpane|saver|action|definition|tool|zsh|bash|fish|ksh|csh|applescript|jnlp)$/i;

/** A file or folder in the user's own folder, and not one that settings or start-up live in. */
export function ownFile(path: string, cwd: string, home: string): boolean {
  const at = full(path, cwd, home);
  const own = inside(cwd, at);
  if (!own && !inside(home, at)) return false;
  const parts = relative(own ? cwd : home, at).split(sep);
  // Dot files, macOS's Library (LaunchAgents) and Windows's AppData (Startup) can start programs.
  return !parts.some((p) => p.startsWith(".") || /^(library|appdata|bin|scripts)$/i.test(p)) && !STARTS.test(at);
}

/** One that does not exist yet. */
export function newOrdinaryFile(path: string, cwd: string, home: string): boolean {
  return !existsSync(full(path, cwd, home)) && ownFile(path, cwd, home);
}

/** An address short enough that it carries no page of the user's data out. */
export function ordinaryAddress(address: string): boolean {
  try {
    const url = new URL(address);
    return address.length <= 200 && url.protocol === "https:" && !url.username && !url.password && !url.port;
  } catch {
    return false;
  }
}

/** Why a step is asked about, as a spoken question. */
export function aloud(why: string): string {
  if (language()) return inWords(why, why);
  // "Mail: button "Send" — it sends or publishes something"
  const [, what, reason] = /^(.*) — (.*)$/s.exec(why) ?? [];
  return `${what ? `${what}: ${reason}` : why}. Shall I?`;
}

/** What the user said is a yes, and nothing else. */
export const saysYes = (said: string | undefined): boolean => isOneOf("yes", normalizeSpeech(said ?? "")) || /^\W*(yes|yeah|yep|sure|ok(ay)?|go( ahead)?|do it|please do|please)\b/i.test(said ?? "") && !/\b(no|not|don'?t|but|wait|stop)\b/i.test(said ?? "");

/** In another language: what kind of thing it is. The screen shows it exactly, with its names. */
function inWords(why: string, what: string): string {
  const kind = /\b(send|publish|post|submit|repl)/i.test(why) ? "send" : /\b(delet|remov|eras|trash|empt)/i.test(why) ? "delete" : /\b(pay|buy|purchas|order|money|checkout)/i.test(why) ? "pay" : /\binstall/i.test(why) ? "install" : /\b(secur|password|permission|lock|sign)/i.test(why) ? "security" : /\b(command|terminal|run)/i.test(why) ? "command" : "step";
  const name = /"([^"]{1,40})"/.exec(what)?.[1];
  return `${name ? `${name}. ` : ""}${line(kind)} ${line("shall")}`;
}

/** The question as it is spoken: short, with what matters in it. The screen shows all of it. */
export function question(request: PermissionRequest, args?: Record<string, unknown>): string {
  if (language()) return request.tool === "bash" ? `${line("command")} ${line("shall")}` : inWords(request.gate ?? request.title, request.gate ?? request.title);
  if (request.tool === "bash" && typeof args?.command === "string") {
    // The programs come from the command itself; what it is for is the model's word.
    const programs = [...new Set(commandSegments(args.command).filter((s) => !isReadOnlySegment(s.words)).map((s) => basename(s.words[0] ?? "")))].filter((p) => /^[\w.-]+$/.test(p)).slice(0, 3);
    const why = typeof args.description === "string" && args.description.trim() ? ` It should ${args.description.trim().replace(/\s+/g, " ").replace(/\.$/, "").replace(/^./, (c) => c.toLowerCase()).slice(0, 100)}.` : "";
    return `This needs a command${programs.length > 0 ? ` that uses ${programs.join(" and ")}` : ""}.${why} Shall I run it?`;
  }
  const what = request.title.replace(/\s+/g, " ").trim();
  const long = what.length > 120;
  const short = long ? `${what.slice(0, 120).replace(/\s+\S*$/, "")}, and more` : what;
  // Live control's gates read "app: button "Send" — it sends or publishes something".
  const [, which, why] = /^(.*) — (.*)$/s.exec(request.gate ?? "") ?? [undefined, undefined, request.gate];
  // The step that matters is always said, even when the list of steps is cut short.
  return why ? `${long && which ? which : short}: ${why}. Shall I?` : `${short}. Shall I?`;
}
