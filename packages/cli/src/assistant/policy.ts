import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PermissionRequest } from "@fry/core";

/**
 * What the assistant may do without asking (Phase 10 §6): the user chose "ask for risky things
 * only". The session runs in ask mode, so every call that changes something comes here. Whatever
 * is not known to be harmless is asked aloud: the model never decides what is risky.
 */
export function mayGoAhead(request: PermissionRequest, args: Record<string, unknown> | undefined, opts: { cwd: string; home?: string }): boolean {
  // Sending, deleting, paying, installing, security, ending the session.
  if (request.gate) return false;
  switch (request.tool) {
    case "live_apps":
    case "live_look":
    case "live_act":
    case "pc":
      return true;
    case "write":
      return typeof args?.path === "string" && newOrdinaryFile(args.path, opts.cwd, opts.home ?? homedir());
    case "web_fetch":
      return typeof args?.url === "string" && ordinaryAddress(args.url);
    default:
      return false;
  }
}

/** A file that does not exist yet, in the user's own folder, and not one that settings or start-up live in. */
export function newOrdinaryFile(path: string, cwd: string, home: string): boolean {
  const full = path.startsWith("~/") ? join(home, path.slice(2)) : isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  if (existsSync(full)) return false;
  const inHome = relative(home, full);
  const own = !relative(cwd, full).startsWith("..") && !isAbsolute(relative(cwd, full));
  if (!own && (inHome.startsWith("..") || isAbsolute(inHome))) return false;
  const parts = (own ? relative(cwd, full) : inHome).split(sep);
  // Dot files, macOS's Library (LaunchAgents) and Windows's AppData (Startup) can start programs.
  return !parts.some((p) => p.startsWith(".") || /^(library|appdata|bin|scripts)$/i.test(p)) && !/\.(app|command|desktop|bat|cmd|exe|ps1|vbs|lnk|scpt|workflow|service|plist|sh)$/i.test(full);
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

/** The question as it is spoken: what, why it is asked, and how to answer. The screen shows all of it. */
export function question(request: PermissionRequest): string {
  const what = request.title.replace(/\s+/g, " ").trim();
  const long = what.length > 160;
  const short = long ? `${what.slice(0, 160).replace(/\s+\S*$/, "")}, and more` : what;
  // Live control's gates read "app: button "Send" — it sends or publishes something".
  const [, which, why] = /^(.*) — (.*)$/s.exec(request.gate ?? "") ?? [undefined, undefined, request.gate];
  // The step that matters is always said, even when the list of steps is cut short.
  const because = why ? ` This needs your yes, because ${why}${long && which ? `: ${which}` : ""}.` : "";
  return `${why ? "" : "May I do this? "}${short}.${because} Yes or no?`;
}
