import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fryCommand, icoFromPng, LINUX_KEY, type ShortcutPlace, shortcutAssets, shortcutsCommand } from "../src/assistant/shortcuts.js";

// Phase 10 §8: shortcuts for the three systems, written into an empty home.

let home: string;
let lines: string[];
let ran: string[][];
let keys: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fry shortcuts "));
  lines = [];
  ran = [];
  keys = "['/org/gnome/mine/']";
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const place = (platform: NodeJS.Platform, more: Partial<ShortcutPlace> = {}): ShortcutPlace => ({
  platform,
  home,
  env: {},
  fry: ["/opt/no de/node", "/opt/fry's/main.js"],
  assets: shortcutAssets(),
  print: (l) => void lines.push(l),
  exec: async (file, args) => {
    ran.push([file, ...args]);
    if (file === "gsettings" && args[0] === "get") return keys;
    if (file === "gsettings" && args[2] === "custom-keybindings") keys = args[3]!;
    if (file === "powershell.exe") {
      const path = /CreateShortcut\('([^']+)'\)/.exec(args.at(-1)!)![1]!;
      writeFileSync(path, Buffer.from("Made by fry shortcuts", "utf16le"));
    }
    return "";
  },
  ...more,
});

describe("shortcuts on Linux", () => {
  it("adds both apps, a hotkey and, when asked, the start at login; and takes away only its own", async () => {
    const p = place("linux");
    expect(await shortcutsCommand(["install", "--login"], p)).toBe(0);
    const hey = join(home, ".local/share/applications/dev.fry.hey.desktop");
    const login = join(home, ".config/autostart/dev.fry.hey.desktop");
    expect(readFileSync(hey, "utf8")).toContain(`Exec="/opt/no de/node" "/opt/fry's/main.js" hey talk\n`);
    expect(readFileSync(login, "utf8")).toContain(" hey start\n");
    // The user's own shortcuts stay.
    expect(keys).toBe("['/org/gnome/mine/', '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/fry-hey/']");
    expect(ran.find((r) => r[3] === "command")?.[4]).toBe(`"'/opt/no de/node' '/opt/fry'\\\\''s/main.js' 'hey' 'talk'"`);
    expect(ran.find((r) => r[3] === "binding")?.[4]).toBe(`"${LINUX_KEY}"`);
    // Twice is the same as once, and without --login it stops starting by itself.
    await shortcutsCommand(["install"], p);
    expect(keys.match(/fry-hey/g)).toHaveLength(1);
    expect(existsSync(login)).toBe(false);
    expect(await shortcutsCommand(["status"], p)).toBe(0);
    await shortcutsCommand(["remove"], p);
    expect(keys).toBe("['/org/gnome/mine/']");
    expect(existsSync(hey)).toBe(false);
    expect(await shortcutsCommand(["status"], p)).toBe(1);
  });

  it("leaves a file of the same name that is not its own", async () => {
    const mine = join(home, ".local/share/applications/dev.fry.fry.desktop");
    mkdirSync(join(home, ".local/share/applications"), { recursive: true });
    writeFileSync(mine, "[Desktop Entry]\nName=Mine\n");
    await shortcutsCommand(["install"], place("linux"));
    await shortcutsCommand(["remove"], place("linux"));
    expect(readFileSync(mine, "utf8")).toContain("Name=Mine");
  });

  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/desktop-file-validate"))("writes files the desktop accepts", async () => {
    await shortcutsCommand(["install", "--login"], place("linux"));
    for (const f of [".local/share/applications/dev.fry.fry.desktop", ".local/share/applications/dev.fry.hey.desktop", ".config/autostart/dev.fry.hey.desktop"]) execFileSync("/usr/bin/desktop-file-validate", [join(home, f)]);
  });
});

describe("shortcuts on macOS", () => {
  it("makes two apps and a login item that starts one of them", async () => {
    const p = place("darwin");
    await shortcutsCommand(["install", "--login"], p);
    const hey = join(home, "Applications/Hey Fry.app");
    const run = join(hey, "Contents/MacOS/run");
    expect(statSync(run).mode & 0o111).not.toBe(0);
    execFileSync("sh", ["-n", run]);
    execFileSync("sh", ["-n", join(home, "Applications/Fry.app/Contents/Resources/fry.command")]);
    expect(readFileSync(run, "utf8")).toContain("'/opt/fry'\\''s/main.js' hey talk");
    expect(readFileSync(join(hey, "Contents/Info.plist"), "utf8")).toContain("NSMicrophoneUsageDescription");
    expect(readFileSync(join(home, "Library/LaunchAgents/dev.fry.hey.plist"), "utf8")).toContain(`<string>${hey}</string><string>--args</string><string>start</string>`);
    await shortcutsCommand(["remove"], p);
    expect(existsSync(hey)).toBe(false);
  });
});

describe("shortcuts on Windows", () => {
  it("makes links through the shell's own object, quietly for the assistant", async () => {
    const driver = join(home, "driver.exe");
    writeFileSync(driver, "MZ");
    const p = place("win32", { quiet: driver, fry: ["C:\\Program Files\\node.exe", "C:\\fry\\main.js"] });
    await shortcutsCommand(["install", "--login"], p);
    const scripts = ran.filter((r) => r[0] === "powershell.exe").map((r) => r.at(-1)!);
    expect(scripts).toHaveLength(3);
    expect(scripts[0]).toContain("TargetPath = 'C:\\Program Files\\node.exe'; $s.Arguments = 'C:\\fry\\main.js'");
    // Its own copy: the driver's file moves with each update.
    const starter = join(home, "AppData/Local/fry/icons/start.exe");
    expect(readFileSync(starter, "utf8")).toBe("MZ");
    expect(scripts[1]).toContain(`TargetPath = '${starter}'; $s.Arguments = '--run "C:\\Program Files\\node.exe" C:\\fry\\main.js hey talk'`);
    expect(await shortcutsCommand(["status"], p)).toBe(0);
    await shortcutsCommand(["remove"], p);
    expect(await shortcutsCommand(["status"], p)).toBe(1);
    expect(existsSync(starter)).toBe(false);
  });

  it("wraps a PNG as an icon", () => {
    const ico = icoFromPng(readFileSync(join(shortcutAssets(), "hey.png")));
    expect(ico.readUInt32LE(14)).toBe(ico.length - 22);
    expect(ico.subarray(23, 26).toString()).toBe("PNG");
  });
});

describe("how Fry is started again", () => {
  it("uses the installer's command, which stays right after an update", () => {
    const main = join(home, "share/fry/app/current/dist/main.js");
    for (const f of [main, join(home, "bin/fry")]) {
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, "");
    }
    expect(fryCommand(main, "/node")).toEqual([join(home, "bin/fry")]);
  });
});
