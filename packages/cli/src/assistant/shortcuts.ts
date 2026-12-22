import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Run, run } from "./system.js";

/**
 * Ways to open Fry without a terminal (Phase 10 §8): Fry and Hey Fry among the computer's apps,
 * a hotkey, and Hey Fry at login when asked. Everything made here is marked, and only what is
 * marked is ever replaced or removed.
 */
export const SHORTCUTS_USAGE = `fry shortcuts install [--login]   Add Fry and Hey Fry to this computer's apps; --login also starts Hey Fry when you log in
fry shortcuts status              What is there
fry shortcuts remove              Take them away again`;

const MARK = "Made by fry shortcuts";

export interface ShortcutPlace {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  exec: Run;
  /** How Fry is started: a program and its first arguments. */
  fry: string[];
  /** The folder with fry.png and hey.png. */
  assets: string;
  print(line: string): void;
  /** Windows: a program that starts another with no console window (the driver). */
  quiet?: string;
}

/** How to start this Fry again, also after an update: the installer's command when it put Fry here. */
export function fryCommand(main = process.argv[1] ?? "", execPath = process.execPath): string[] {
  const at = main.replaceAll("\\", "/").indexOf("/share/fry/app/current/dist/main.js");
  const launcher = at > 0 ? join(main.slice(0, at), "bin", "fry") : undefined;
  if (launcher && existsSync(launcher)) return [launcher];
  // Windows installs through a junction called current, which must stay in the path.
  return [execPath, /[\\/]current[\\/]/.test(main) ? resolve(main) : realpathSync(main)];
}

export function shortcutAssets(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const d of [join(here, "../../assets"), join(here, "../../../assets")]) if (existsSync(join(d, "fry.png"))) return d;
  throw new Error("Fry's icons are missing from this install.");
}

interface Entry {
  path: string;
  what: string;
  write(): void | Promise<void>;
}

/** Whether Fry made this file or folder. */
function ours(path: string): boolean {
  const file = path.endsWith(".app") ? join(path, "Contents/Resources/made-by-fry") : path;
  try {
    const bytes = readFileSync(file);
    return path.endsWith(".png") || bytes.includes(MARK) || bytes.includes(Buffer.from(MARK, "utf16le"));
  } catch {
    return false;
  }
}

const put = (path: string, text: string | Buffer, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
};

// ── Linux ─────────────────────────────────────────────────────────────

/** An argument of a .desktop file's Exec line. */
const execArg = (a: string) => `"${a.replace(/(["`$\\])/g, "\\$1").replaceAll("\\", "\\\\").replaceAll("%", "%%")}"`;
const KEYS = "org.gnome.settings-daemon.plugins.media-keys";
const KEY_PATH = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/fry-hey/";
export const LINUX_KEY = "<Super><Alt>space";

function linux(p: ShortcutPlace, login: boolean): Entry[] {
  const data = p.env.XDG_DATA_HOME || join(p.home, ".local/share");
  const config = p.env.XDG_CONFIG_HOME || join(p.home, ".config");
  // Named for Fry alone, so an icon of another program is never in the way.
  const icon = (n: string) => join(data, "icons/hicolor/256x256/apps", `dev.fry.${n}.png`);
  const command = p.fry.map(execArg).join(" ");
  const file = (name: string, about: string, args: string, i: string, more = "") =>
    `[Desktop Entry]\n# ${MARK}\nType=Application\nName=${name}\nComment=${about}\nExec=${command}${args}\nIcon=${icon(i)}\n${more}`;
  const hey = (args: string, more = "") => file("Hey Fry", "Voice assistant: say what you want done", args, "hey", `Terminal=false\nStartupNotify=false\nKeywords=voice;assistant;fry;\n${more}`);
  return [
    { path: icon("fry"), what: "icon", write: () => put(icon("fry"), readFileSync(join(p.assets, "fry.png"))) },
    { path: icon("hey"), what: "icon", write: () => put(icon("hey"), readFileSync(join(p.assets, "hey.png"))) },
    { path: join(data, "applications/dev.fry.fry.desktop"), what: "Fry, in the app grid", write() { put(this.path, file("Fry", "Coding agent and assistant", "", "fry", "Terminal=true\nCategories=Development;\nKeywords=agent;code;ai;\n")); } },
    { path: join(data, "applications/dev.fry.hey.desktop"), what: "Hey Fry, in the app grid", write() { put(this.path, hey(" hey talk", `Categories=Utility;\nActions=stop;\n\n[Desktop Action stop]\nName=Stop Hey Fry\nExec=${command} hey stop\n`)); } },
    ...(login ? [{ path: join(config, "autostart/dev.fry.hey.desktop"), what: "Hey Fry at login", write(this: Entry) { put(this.path, hey(" hey start", "X-GNOME-Autostart-enabled=true\n")); } }] : []),
  ];
}

const list = (text: string) => [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
const quoted = (items: string[]) => (items.length === 0 ? "@as []" : `[${items.map((i) => `'${i}'`).join(", ")}]`);

/** GNOME's own custom shortcut. Returns what to say, or undefined where there is no GNOME. */
async function gnomeKey(p: ShortcutPlace, on: boolean): Promise<string | undefined> {
  let now: string[];
  try {
    now = list(await p.exec("gsettings", ["get", KEYS, "custom-keybindings"]));
  } catch {
    return undefined;
  }
  const others = now.filter((k) => k !== KEY_PATH);
  if (!on) {
    if (others.length === now.length) return undefined;
    await p.exec("gsettings", ["set", KEYS, "custom-keybindings", quoted(others)]);
    await p.exec("gsettings", ["reset-recursively", `${KEYS}.custom-keybinding:${KEY_PATH}`]).catch(() => "");
    return "the hotkey";
  }
  const set = (key: string, value: string) => p.exec("gsettings", ["set", `${KEYS}.custom-keybinding:${KEY_PATH}`, key, value]);
  // gsettings reads a GVariant string; the command itself is split like a shell's, without one.
  const word = (a: string) => `'${a.replaceAll("'", "'\\''")}'`;
  const variant = (s: string) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  await set("name", variant("Hey Fry"));
  await set("command", variant([...p.fry, "hey", "talk"].map(word).join(" ")));
  await set("binding", variant(LINUX_KEY));
  await p.exec("gsettings", ["set", KEYS, "custom-keybindings", quoted([...others, KEY_PATH])]);
  return "Super+Alt+Space, the hotkey";
}

// ── macOS ─────────────────────────────────────────────────────────────

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const sh = (a: string) => `'${a.replaceAll("'", "'\\''")}'`;

function mac(p: ShortcutPlace, login: boolean): Entry[] {
  const apps = join(p.home, "Applications");
  const command = p.fry.map(sh).join(" ");
  const bundle = async (path: string, id: string, icon: string, script: string, extra: string) => {
    const name = basename(path, ".app");
    rmSync(path, { recursive: true, force: true });
    put(
      join(path, "Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>CFBundleIdentifier</key><string>${id}</string>\n<key>CFBundleName</key><string>${name}</string>\n<key>CFBundleExecutable</key><string>run</string>\n<key>CFBundleIconFile</key><string>icon</string>\n<key>CFBundlePackageType</key><string>APPL</string>\n<key>CFBundleShortVersionString</key><string>1</string>\n<key>LSMinimumSystemVersion</key><string>14.0</string>\n${extra}</dict></plist>\n`,
    );
    put(join(path, "Contents/MacOS/run"), script, 0o755);
    put(join(path, "Contents/Resources/made-by-fry"), `${MARK}\n`);
    // A plain icon is no reason to stop.
    await p.exec("sips", ["-s", "format", "icns", join(p.assets, `${icon}.png`), "--out", join(path, "Contents/Resources/icon.icns")]).catch(() => "");
    // macOS remembers its permissions by signature; this one is the computer's own.
    await p.exec("codesign", ["--force", "--sign", "-", path]).catch(() => "");
  };
  const fry = join(apps, "Fry.app");
  const hey = join(apps, "Hey Fry.app");
  const agent = join(p.home, "Library/LaunchAgents/dev.fry.hey.plist");
  return [
    {
      path: fry,
      what: "Fry, in Applications",
      async write() {
        await bundle(fry, "dev.fry.fry", "fry", `#!/bin/sh\n# ${MARK}\nexec open -a Terminal "$(dirname "$0")/../Resources/fry.command"\n`, "");
        put(join(fry, "Contents/Resources/fry.command"), `#!/bin/sh\n# ${MARK}\ncd "$HOME" && clear && exec ${command}\n`, 0o755);
        await p.exec("codesign", ["--force", "--sign", "-", fry]).catch(() => "");
      },
    },
    {
      path: hey,
      what: "Hey Fry, in Applications",
      // The assistant runs as this app, so macOS asks for the microphone in its name.
      write: () =>
        bundle(
          hey,
          "dev.fry.hey",
          "hey",
          `#!/bin/sh\n# ${MARK}\ncd "$HOME" || exit 1\n${command} hey status >/dev/null 2>&1 && exec ${command} hey talk\nmkdir -p "$HOME/Library/Logs"\n[ "\${1:-}" = start ] || export FRY_HEY_TALK=1\nexec ${command} hey >"$HOME/Library/Logs/hey-fry.log" 2>&1\n`,
          `<key>LSUIElement</key><true/>\n<key>NSMicrophoneUsageDescription</key><string>Hey Fry listens for its name on this Mac, and to what you ask after it.</string>\n<key>NSAppleEventsUsageDescription</key><string>Hey Fry controls your music and the volume when you ask it to.</string>\n`,
        ),
    },
    ...(login
      ? [
          {
            path: agent,
            what: "Hey Fry at login",
            write: () =>
              put(
                agent,
                `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${MARK} -->\n<plist version="1.0"><dict>\n<key>Label</key><string>dev.fry.hey</string>\n<key>ProgramArguments</key><array>${["/usr/bin/open", "-g", hey, "--args", "start"].map((a) => `<string>${xml(a)}</string>`).join("")}</array>\n<key>RunAtLoad</key><true/>\n</dict></plist>\n`,
              ),
          },
        ]
      : []),
  ];
}

// ── Windows ───────────────────────────────────────────────────────────

const psString = (s: string) => `'${s.replaceAll("'", "''")}'`;
/** One argument on a Windows command line, by the rules programs split it with. */
const winArg = (a: string) => (/[\s"]/.test(a) || a === "" ? `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"` : a);

/** An .ico holding one PNG, which Windows has read since Vista. Its size byte 0 means 256. */
export function icoFromPng(png: Buffer): Buffer {
  const head = Buffer.alloc(22);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(1, 4);
  head.writeUInt16LE(1, 10);
  head.writeUInt16LE(32, 12);
  head.writeUInt32LE(png.length, 14);
  head.writeUInt32LE(22, 18);
  return Buffer.concat([head, png]);
}

function windows(p: ShortcutPlace, login: boolean): Entry[] {
  const roaming = p.env.APPDATA || join(p.home, "AppData/Roaming");
  const local = p.env.LOCALAPPDATA || join(p.home, "AppData/Local");
  const menu = join(roaming, "Microsoft/Windows/Start Menu/Programs");
  const icon = (n: string) => join(local, "fry/icons", `${n}.ico`);
  // A copy: the driver's own file has another name after each update.
  const starter = join(local, "fry/icons/start.exe");
  const link = (path: string, what: string, i: string, args: string[], quiet: boolean): Entry => ({
    path,
    what,
    async write() {
      const [program, ...rest] = quiet && p.quiet ? [resolve(starter), "--run", ...p.fry, ...args] : [...p.fry, ...args];
      put(icon(i), icoFromPng(readFileSync(join(p.assets, `${i}.png`))));
      if (quiet && p.quiet) copyFileSync(p.quiet, starter);
      mkdirSync(dirname(path), { recursive: true });
      const lines = [`$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psString(resolve(path))})`, `$s.TargetPath = ${psString(program!)}`, `$s.Arguments = ${psString(rest.map(winArg).join(" "))}`, `$s.WorkingDirectory = ${psString(p.home)}`, `$s.IconLocation = ${psString(`${resolve(icon(i))},0`)}`, `$s.Description = ${psString(MARK)}`, "$s.Save()"];
      await p.exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", lines.join("; ")]);
    },
  });
  return [
    link(join(menu, "Fry.lnk"), "Fry, in the Start menu", "fry", [], false),
    link(join(menu, "Hey Fry.lnk"), "Hey Fry, in the Start menu", "hey", ["hey", "talk"], true),
    ...(login ? [link(join(menu, "Startup/Hey Fry.lnk"), "Hey Fry at login", "hey", ["hey", "start"], true)] : []),
  ];
}

// ── the command ───────────────────────────────────────────────────────

const entries = (p: ShortcutPlace, login: boolean) => (p.platform === "darwin" ? mac(p, login) : p.platform === "win32" ? windows(p, login) : linux(p, login));

export async function shortcutsCommand(args: readonly string[], p: ShortcutPlace): Promise<number> {
  const [sub = "status", ...rest] = args;
  const login = rest.includes("--login");
  if (!["install", "remove", "status"].includes(sub) || rest.some((a) => a !== "--login") || (login && sub !== "install")) {
    p.print(SHORTCUTS_USAGE);
    return 1;
  }
  const all = entries(p, true);
  if (sub === "status") {
    const there = all.filter((e) => e.what !== "icon" && ours(e.path));
    for (const e of there) p.print(`${e.what}: ${e.path}`);
    if (there.length === 0) p.print("No shortcuts yet. `fry shortcuts install` adds them.");
    return there.length > 0 ? 0 : 1;
  }
  if (sub === "remove") {
    let n = 0;
    for (const e of all) {
      if (!existsSync(e.path) || !ours(e.path)) continue;
      rmSync(e.path, { recursive: true, force: true });
      if (e.what !== "icon") p.print(`Removed ${e.what}.`);
      n++;
    }
    const key = p.platform === "linux" ? await gnomeKey(p, false) : undefined;
    if (key) p.print(`Removed ${key}.`);
    if (p.platform === "win32") rmSync(join(p.env.LOCALAPPDATA || join(p.home, "AppData/Local"), "fry/icons"), { recursive: true, force: true });
    if (n === 0 && !key) p.print("There were no shortcuts to remove.");
    await refresh(p);
    return 0;
  }
  for (const e of entries(p, login)) {
    if (existsSync(e.path) && !ours(e.path)) {
      p.print(`Left ${e.path} alone: something else made it.`);
      continue;
    }
    await e.write();
    if (e.what !== "icon") p.print(`Added ${e.what}: ${e.path}`);
  }
  // Asked for again without --login: it no longer starts by itself.
  const atLogin = all.find((e) => e.what === "Hey Fry at login")!;
  if (!login && existsSync(atLogin.path) && ours(atLogin.path)) {
    rmSync(atLogin.path, { force: true });
    p.print("Hey Fry no longer starts at login.");
  }
  if (p.platform === "linux") {
    const key = await gnomeKey(p, true);
    p.print(key ? `Added ${key}: it makes Hey Fry listen.` : "This desktop is not GNOME: give a key of your choice the command `fry hey talk` in its settings.");
  } else p.print(`While Hey Fry runs, ${p.platform === "darwin" ? "Control+Option+Command+Space" : "Ctrl+Alt+Space"} makes it listen.`);
  if (!login) p.print("`fry shortcuts install --login` also starts Hey Fry when you log in.");
  await refresh(p);
  return 0;
}

/** Tell the desktop its list of apps changed; it finds out by itself where this is missing. */
async function refresh(p: ShortcutPlace): Promise<void> {
  if (p.platform === "linux") await p.exec("update-desktop-database", [join(p.env.XDG_DATA_HOME || join(p.home, ".local/share"), "applications")]).catch(() => "");
}

export const thisComputer = (print: (l: string) => void, quiet?: string): ShortcutPlace => ({ platform: process.platform, home: homedir(), env: process.env, exec: run, fry: fryCommand(), assets: shortcutAssets(), print, ...(quiet ? { quiet } : {}) });
