import { isOffline, OfflineError, staysHere } from "../offline.js";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname, loadavg, uptime } from "node:os";
import { join } from "node:path";

/**
 * What the assistant does with the computer itself (Phase 10 §5): volume, music, locking, opening.
 * Every program gets its arguments as a list, never through a shell.
 */

export type MediaKey = "play" | "pause" | "toggle" | "next" | "previous";
export type PowerAction = "lock" | "sleep" | "shutdown" | "restart" | "logout";

export interface SystemControl {
  /** Change by some percent, set to a percent, or mute. Returns the volume now, when known. */
  volume(change: { by?: number; to?: number; mute?: boolean }): Promise<number | undefined>;
  media(key: MediaKey): Promise<void>;
  battery(): Promise<{ percent: number; charging: boolean } | undefined>;
  power(action: PowerAction): Promise<void>;
  /** Open an http or https address in the browser. */
  openUrl(url: string): Promise<void>;
  /** Open one of Fry's own places (tasks.ts): a folder, or a page of the system's settings. Never what a model or a user named. */
  openPlace?(place: string): Promise<void>;
}

const place = (p: string) => p.replace(/^~/, homedir());

export type Run = (file: string, args: string[]) => Promise<string>;

export const run: Run = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim().split("\n").pop() ?? `${file} failed`));
      else resolve(stdout);
    });
  });

/** Only web addresses: a file: or an app's own scheme could start anything. */
export function webAddress(text: string): string {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error(`"${text}" is not a web address.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only http and https addresses are opened.");
  if (url.username || url.password) throw new Error("An address with a name or password in it is not opened.");
  return url.href;
}

const percent = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

function linux(exec: Run): SystemControl {
  const sink = "@DEFAULT_AUDIO_SINK@";
  const player = async () => {
    const names = await exec("gdbus", ["call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.ListNames"]);
    const players = [...names.matchAll(/'(org\.mpris\.MediaPlayer2\.[^']+)'/g)].map((m) => m[1]!);
    if (players.length === 0) throw new Error("Nothing that plays music or video is open.");
    // The one that is playing, else the first.
    for (const p of players) {
      const status = await exec("gdbus", ["call", "--session", "--dest", p, "--object-path", "/org/mpris/MediaPlayer2", "--method", "org.freedesktop.DBus.Properties.Get", "org.mpris.MediaPlayer2.Player", "PlaybackStatus"]).catch(() => "");
      if (status.includes("Playing")) return p;
    }
    return players[0]!;
  };
  return {
    async volume({ by, to, mute }) {
      if (mute !== undefined) await exec("wpctl", ["set-mute", sink, mute ? "1" : "0"]);
      else {
        await exec("wpctl", ["set-mute", sink, "0"]);
        if (to !== undefined) await exec("wpctl", ["set-volume", "-l", "1.0", sink, `${percent(to)}%`]);
        else if (by) await exec("wpctl", ["set-volume", "-l", "1.0", sink, `${percent(Math.abs(by))}%${by > 0 ? "+" : "-"}`]);
      }
      const now = /([\d.]+)/.exec(await exec("wpctl", ["get-volume", sink]))?.[1];
      return now === undefined ? undefined : percent(Number(now) * 100);
    },
    async media(key) {
      const method = { play: "Play", pause: "Pause", toggle: "PlayPause", next: "Next", previous: "Previous" }[key];
      await exec("gdbus", ["call", "--session", "--dest", await player(), "--object-path", "/org/mpris/MediaPlayer2", "--method", `org.mpris.MediaPlayer2.Player.${method}`]);
    },
    battery() {
      const root = "/sys/class/power_supply";
      for (const name of existsSync(root) ? readdirSync(root) : []) {
        try {
          const file = (f: string) => readFileSync(join(root, name, f), "utf8").trim();
          if (file("type") !== "Battery" || (existsSync(join(root, name, "scope")) && file("scope") === "Device")) continue;
          return Promise.resolve({ percent: Number(file("capacity")), charging: file("status") !== "Discharging" });
        } catch {
          // not a battery that reports its charge
        }
      }
      return Promise.resolve(undefined);
    },
    async power(action) {
      if (action === "lock") await exec("loginctl", ["lock-session"]);
      else if (action === "logout") await exec("gnome-session-quit", ["--logout", "--no-prompt"]);
      else await exec("systemctl", [{ sleep: "suspend", shutdown: "poweroff", restart: "reboot" }[action]]);
    },
    async openUrl(url) {
      if (isOffline() && !staysHere(url)) throw new OfflineError(new URL(webAddress(url)).hostname);
      await exec("xdg-open", [webAddress(url)]);
    },
    async openPlace(p) {
      const page = /^settings:(.*)$/.exec(p)?.[1];
      if (page === undefined) return void (await exec("xdg-open", [place(p)]));
      // The settings stay open for as long as the program runs, so its end is not waited for.
      const started = exec("gnome-control-center", page ? [page] : []);
      await Promise.race([started, new Promise((r) => setTimeout(r, 1500).unref())]);
      started.catch(() => {});
    },
  };
}

function mac(exec: Run): SystemControl {
  const script = (line: string) => exec("osascript", ["-e", line]);
  return {
    async volume({ by, to, mute }) {
      if (mute !== undefined) await script(`set volume output muted ${mute}`);
      else {
        const now = Number(await script("output volume of (get volume settings)"));
        await script(`set volume output volume ${percent(to ?? now + (by ?? 0))} without output muted`);
      }
      const after = Number(await script("output volume of (get volume settings)"));
      return Number.isFinite(after) ? percent(after) : undefined;
    },
    async media(key) {
      const verb = { play: "play", pause: "pause", toggle: "playpause", next: "next track", previous: "previous track" }[key];
      for (const player of ["Spotify", "Music"]) {
        // An app that is not on this Mac is an error, not a "no".
        if ((await script(`application "${player}" is running`).catch(() => "")).trim() !== "true") continue;
        await script(`tell application "${player}" to ${verb}`);
        return;
      }
      if (key !== "play" && key !== "toggle") throw new Error("Neither Music nor Spotify is open.");
      await script('tell application "Music" to play');
    },
    async battery() {
      const out = await exec("pmset", ["-g", "batt"]);
      const found = /(\d+)%/.exec(out);
      return found ? { percent: Number(found[1]), charging: !out.includes("'Battery Power'") } : undefined;
    },
    async power(action) {
      // The display's sleep locks the Mac when it asks for a password at once, which is the default.
      if (action === "lock") await exec("pmset", ["displaysleepnow"]);
      else await script(`tell application "System Events" to ${{ sleep: "sleep", shutdown: "shut down", restart: "restart", logout: "log out" }[action]}`);
    },
    async openUrl(url) {
      if (isOffline() && !staysHere(url)) throw new OfflineError(new URL(webAddress(url)).hostname);
      await exec("open", [webAddress(url)]);
    },
    async openPlace(p) {
      await exec("open", [place(p)]);
    },
  };
}

function windows(exec: Run): SystemControl {
  const ps = (line: string) => exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", line]);
  const key = (code: number, times = 1) => ps(`$s = New-Object -ComObject WScript.Shell; 1..${times} | ForEach-Object { $s.SendKeys([char]${code}) }`);
  return {
    // The volume keys move it by 2 each, and nothing reads it back.
    async volume({ by, to, mute }) {
      if (mute !== undefined) await key(173);
      else if (to !== undefined) {
        await key(174, 50);
        if (percent(to) >= 2) await key(175, Math.round(percent(to) / 2));
        return percent(to);
      } else if (by) await key(by > 0 ? 175 : 174, Math.max(1, Math.round(percent(Math.abs(by)) / 2)));
      return undefined;
    },
    async media(k) {
      await key({ play: 179, pause: 179, toggle: 179, next: 176, previous: 177 }[k]);
    },
    async battery() {
      const out = await ps("Get-CimInstance Win32_Battery | Select-Object -First 1 | ForEach-Object { \"$($_.EstimatedChargeRemaining) $($_.BatteryStatus)\" }");
      const found = /(\d+) (\d+)/.exec(out);
      return found ? { percent: Number(found[1]), charging: found[2] !== "1" } : undefined;
    },
    async power(action) {
      if (action === "lock") await exec("rundll32.exe", ["user32.dll,LockWorkStation"]);
      else if (action === "sleep") await ps("Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)");
      else await exec("shutdown.exe", { shutdown: ["/s", "/t", "5"], restart: ["/r", "/t", "5"], logout: ["/l"] }[action]);
    },
    async openUrl(url) {
      if (isOffline() && !staysHere(url)) throw new OfflineError(new URL(webAddress(url)).hostname);
      await exec("rundll32.exe", ["url.dll,FileProtocolHandler", webAddress(url)]);
    },
    async openPlace(p) {
      // Explorer answers 1 also when it opened what was asked.
      await exec("explorer.exe", [place(p).replaceAll("/", "\\")]).catch(() => {});
    },
  };
}

export function systemControl(platform: NodeJS.Platform = process.platform, exec: Run = run): SystemControl {
  return platform === "darwin" ? mac(exec) : platform === "win32" ? windows(exec) : linux(exec);
}

/** A line about the computer, for the model. */
export function computerStatus(): string {
  const hours = uptime() / 3600;
  return `${hostname()}, on for ${hours < 48 ? `${Math.round(hours)} hours` : `${Math.round(hours / 24)} days`}${process.platform === "win32" ? "" : `, load ${loadavg()[0]!.toFixed(1)}`}`;
}
