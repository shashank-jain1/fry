import type { ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AnyTool, ToolError, wrapUntrusted } from "@fry/core";
import type { HelperApi, PrivateSession } from "@fry/live";

/**
 * /try (Phase 16 §1 B): Fry starts the project's app and uses it as a person would. A web page is used
 * through the `page` tool. A desktop app is started on a private desktop on Linux, and used there with the
 * live tools, so nothing happens on the user's own; on a Mac or Windows it is the user's desktop, with /live.
 */

/** How long an app may take to show its first window: some are compiled first. */
const WINDOW_MS = 60_000;
const MAX_OUTPUT = 20_000;

const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

/** Whether the project makes a desktop app, judged by what it depends on. */
export function desktopProject(cwd: string): boolean {
  const pkg = read(join(cwd, "package.json"));
  if (/"(?:electron|@tauri-apps\/api|@tauri-apps\/cli|nw|@neutralinojs\/lib|react-native-windows|react-native-macos)"\s*:/.test(pkg)) return true;
  if (/^\s*(?:tauri|gtk4?|gtk-rs|libadwaita|iced|egui|eframe|slint|druid|fltk|relm4?|gpui)\b.*=/m.test(read(join(cwd, "Cargo.toml")))) return true;
  if (existsSync(join(cwd, "src-tauri"))) return true;
  let names: string[] = [];
  try {
    names = readdirSync(cwd).slice(0, 500);
  } catch {
    return false;
  }
  if (names.some((n) => /\.(?:xcodeproj|xcworkspace)$/.test(n))) return true;
  if (names.some((n) => /\.csproj$/.test(n) && /UseWPF|UseWindowsForms|Avalonia|WindowsAppSDK/.test(read(join(cwd, n))))) return true;
  if (/fyne\.io\/fyne|gioui\.org|wailsapp\/wails/.test(read(join(cwd, "go.mod")))) return true;
  if (/find_package\s*\(\s*(?:Qt\d?|wxWidgets)|gtk4|gtk\+-3\.0/i.test(`${read(join(cwd, "CMakeLists.txt"))}${read(join(cwd, "meson.build"))}`)) return true;
  if (/^\s*["']?(?:pyqt\d|pyside\d|pygobject|wxpython|kivy|customtkinter|flet)\b/im.test(`${read(join(cwd, "requirements.txt"))}\n${read(join(cwd, "pyproject.toml"))}`)) return true;
  return names.filter((n) => n.endsWith(".py")).slice(0, 30).some((n) => /^\s*(?:import|from)\s+(?:tkinter|gi\b|PyQt\d|PySide\d|wx|kivy|customtkinter)/m.test(read(join(cwd, n))));
}

export type TryPlace = "private" | "desktop" | "none";

export function tryPrompt(what: string, place: TryPlace): string {
  const how = {
    private: "It is a desktop app: start it with try_start. It opens on a private desktop that nobody sees, with an empty home folder. Then use live_look and live_act with the app's name as try_start gives it. If it turns out to be a web page or a command-line program, use what is below instead.",
    desktop: "Live control is on: a desktop app runs on the user's own desktop. Start it if it is not running, then use live_look and live_act.",
    none: "",
  }[place];
  return [
    `Try this project's app the way a person would: ${what || "whatever was changed last; when nothing was, its main purpose"}.`,
    "",
    ...(how ? [`- ${how}`] : []),
    "- A web page: start its server in the background, then use the page tool. A command-line program: run it with bash.",
    "- Do what a user would do, and look at what comes of it. Then try what goes wrong easily: empty and very long input, doing it twice, going back.",
    "- Change no file unless the request asks for a fix. When it does: see the fault happen in the app first, write a test that fails because of it, fix it, then do the same steps in the app again and see that it is gone.",
    "- Stop what you started when you are done.",
    "- Keep a picture with try_picture of each thing you will report, at the moment it shows: the user gets them with your report.",
    "- Report in a few lines: what you did, what you saw, and what is wrong, with the steps to see it. Say that something works only if you saw it work.",
  ].join("\n");
}

/** Starts the project's app on the private desktop and waits for its window. */
export function tryStartTool(desk: PrivateSession, helper: HelperApi, cwd: string): AnyTool {
  let running: { child: ChildProcess; command: string; out: string; ended?: string } | undefined;
  const stop = () => {
    if (running?.child.pid && running.ended === undefined) {
      try {
        process.kill(-running.child.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    running = undefined;
  };
  const output = () => (running?.out.trim() ? wrapUntrusted("output of the app", running.out.trim()) : "It has printed nothing.");
  const windows = async () => new Map((await helper.apps()).flatMap((a) => (a.name === "gnome-shell" ? [] : a.windows.map((w) => [`${a.pid}/${w.title}`, { app: a.name, title: w.title }] as const))));
  return {
    name: "try_start",
    description: "Start the project's desktop app on the private desktop, and wait for its window. Starting again stops the one before. Without a command: what the app has printed so far.",
    parameters: { type: "object", properties: { command: { type: "string", description: "A shell command, run in the project folder, that stays in the foreground" } } },
    kind: "exec",
    // Judged as the command it runs, outside any sandbox.
    describe: (args: { command?: string }) => (args.command?.trim() ? { subject: args.command, paths: [], title: args.command, permission: "exec" } : { subject: "output", paths: [], title: "What the app printed", permission: "read" }),
    async execute(args: { command?: string }, ctx) {
      const command = args.command?.trim();
      if (!command) return { content: running ? `${running.ended ?? "It is running."}\n${output()}` : "No app was started yet." };
      if (ctx.state.exec) throw new ToolError("This project's commands run elsewhere (a container or another computer), so its app cannot be started on the private desktop here.");
      stop();
      const before = await windows();
      const child = desk.launch("bash", ["-c", 'cd "$1" && export ELECTRON_OZONE_PLATFORM_HINT=wayland && exec bash -c "$2" 2>&1', "try", cwd, command], { output: true });
      const now: NonNullable<typeof running> = { child, command, out: "" };
      running = now;
      child.stdout?.on("data", (b: Buffer) => (now.out = (now.out + b.toString()).slice(-MAX_OUTPUT)));
      child.on("exit", (code, signal) => (now.ended = `It has ended${code === null ? ` (${signal})` : `, exit code ${code}`}.`));
      const end = Date.now() + WINDOW_MS;
      while (Date.now() < end && !ctx.signal.aborted) {
        const fresh = [...(await windows())].filter(([id, w]) => !before.has(id) && w.title).map(([, w]) => w);
        if (fresh.length > 0) return { content: wrapUntrusted("screen: windows", fresh.map((w) => `app ${w.app}: window "${w.title}"`).join("\n")) };
        if (now.ended && now.ended !== "It has ended, exit code 0.") return { content: `${now.ended} No window came up.\n${output()}`, isError: true };
        await new Promise((r) => setTimeout(r, 150));
      }
      return { content: `No window came up in ${WINDOW_MS / 1000} seconds. ${now.ended ?? "It is still running."}\n${output()}`, isError: true };
    },
  };
}
