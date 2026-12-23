import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * A private, headless GNOME session (Phase 8 §9): its own D-Bus bus, home and runtime folder,
 * with the accessibility registry, PipeWire and `gnome-shell --headless`. Nothing in it can
 * reach the desktop in use, so tests and `fry live --test-session` drive it freely.
 */
export interface PrivateSession {
  /** The environment for programs inside the session: apps, the helper. */
  env: NodeJS.ProcessEnv;
  busAddress: string;
  root: string;
  /** Start a program inside the session. It is stopped with the session. `output` pipes its stdout. */
  launch(command: string, args?: string[], opts?: { output?: boolean }): ChildProcess;
  stop(): Promise<void>;
}

const WAYLAND = "fry-live-0";

/** What is missing for a private session on this machine, or an empty list. */
export function privateSessionMissing(): string[] {
  const missing: string[] = [];
  for (const program of ["gnome-shell", "dbus-daemon", "python3", "pipewire", "wireplumber", "gst-launch-1.0"]) {
    if (!onPath(program)) missing.push(program);
  }
  for (const file of ["/usr/libexec/at-spi-bus-launcher", "/usr/libexec/at-spi2-registryd"]) if (!existsSync(file)) missing.push(file);
  if (!missing.includes("python3") && !pythonHasBindings()) missing.push("python3-gi with Atspi 2.0 (gir1.2-atspi-2.0)");
  return missing;
}

export function pythonHasBindings(): boolean {
  try {
    execFileSync("python3", ["-c", "import gi; gi.require_version('Atspi','2.0'); gi.require_version('GdkPixbuf','2.0'); from gi.repository import Atspi, GdkPixbuf"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

function onPath(program: string): boolean {
  return (process.env.PATH ?? "").split(":").some((dir) => dir && existsSync(join(dir, program)));
}

export interface PrivateSessionOptions {
  width?: number;
  height?: number;
  root?: string;
  /** Shell extensions (their folders) installed and enabled in the private home, e.g. Fry's overlay. */
  extensions?: string[];
  /** Animations from the start; off when unset. */
  animations?: boolean;
  /** With Fry's overlay: wait until the shell shows the desktop (default true). */
  waitForDesktop?: boolean;
}

export async function startPrivateSession(opts: PrivateSessionOptions = {}): Promise<PrivateSession> {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "fry-live-session-"));
  const home = join(root, "home");
  const run = join(root, "run");
  mkdirSync(home, { recursive: true });
  mkdirSync(run, { recursive: true });
  chmodSync(run, 0o700);
  // No search for other computers: a file dialog would start one, and it cannot be stopped from outside.
  // Settings live in a key file in the private home: no dconf service, nothing of the user's.
  const uuids: string[] = [];
  for (const dir of opts.extensions ?? []) {
    const uuid = basename(dir);
    const dest = join(home, ".local/share/gnome-shell/extensions", uuid);
    cpSync(dir, dest, { recursive: true });
    compileSchemas(dest);
    uuids.push(uuid);
  }
  mkdirSync(join(home, ".config/glib-2.0/settings"), { recursive: true });
  writeFileSync(
    join(home, ".config/glib-2.0/settings/keyfile"),
    `[org/gnome/shell]\nenabled-extensions=[${uuids.map((u) => `'${u}'`).join(", ")}]\ndisable-user-extensions=false\nstart-in-overview=false\n\n[org/gnome/desktop/interface]\nenable-animations=${opts.animations === true}\nenable-hot-corners=false\n\n[org/gnome/system/wsdd]\ndisplay-mode='disabled'\n\n[org/gnome/system/dns-sd]\ndisplay-local='disabled'\n`,
  );
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_RUNTIME_DIR: run,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_DIRS: process.env.XDG_DATA_DIRS ?? "/usr/local/share:/usr/share",
    LANG: process.env.LANG ?? "C.UTF-8",
    // The portal picks its GNOME backend (screen sharing, remote desktop) by these.
    XDG_CURRENT_DESKTOP: "GNOME",
    XDG_SESSION_DESKTOP: "gnome",
    XDG_SESSION_TYPE: "wayland",
    GSETTINGS_BACKEND: "keyfile",
    // Tests on a computer whose file watchers are used up give the session a library that needs none.
    ...(process.env.FRY_LIVE_SESSION_PRELOAD ? { LD_PRELOAD: process.env.FRY_LIVE_SESSION_PRELOAD } : {}),
  };
  const children: ChildProcess[] = [];
  const start = (command: string, args: string[], env: NodeJS.ProcessEnv, output = false, log?: string): ChildProcess => {
    const err = log ? openSync(log, "a") : "ignore";
    const child = spawn(command, args, { env, stdio: ["ignore", output ? "pipe" : "ignore", err], detached: true });
    if (typeof err === "number") closeSync(err);
    child.on("error", () => {});
    children.push(child);
    return child;
  };

  // The bus first: everything else lives on it.
  const bus = spawn("dbus-daemon", ["--session", "--nofork", "--print-address=1", "--nopidfile"], { env: base, stdio: ["ignore", "pipe", "ignore"], detached: true });
  children.push(bus);
  const busAddress = await new Promise<string>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("The private D-Bus did not start.")), 5000);
    bus.stdout!.on("data", (b: Buffer) => {
      out += b.toString();
      const line = out.split("\n")[0];
      if (out.includes("\n") && line) {
        clearTimeout(timer);
        resolve(line.trim());
      }
    });
    bus.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  const env: NodeJS.ProcessEnv = { ...base, DBUS_SESSION_BUS_ADDRESS: busAddress };
  const stop = async (): Promise<void> => {
    for (const child of children.reverse()) {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    await new Promise((r) => setTimeout(r, 300));
    for (const child of children) {
      try {
        if (child.pid && child.exitCode === null) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    // Some start helpers in groups of their own. First a request, so that what is mounted is given back.
    if (stopAllIn(run, "SIGTERM") > 0) {
      await new Promise((r) => setTimeout(r, 200));
      stopAllIn(run, "SIGKILL");
    }
    if (!opts.root) rmSync(root, { recursive: true, force: true });
  };
  try {
    // A private bus has no systemd to activate the accessibility registry, so start it by hand.
    const a11yLog = join(root, "a11y.log");
    start("/usr/libexec/at-spi-bus-launcher", ["--launch-immediately"], env, false, a11yLog);
    await waitFor(() => busHasName(busAddress, "org.a11y.Bus"), 15_000, () => {
      const said = existsSync(a11yLog) ? readFileSync(a11yLog, "utf8") : "";
      // Editors and desktop apps each take some of the file watchers a user may have (128 by default).
      if (/Too many open files/.test(said)) return "The accessibility bus did not start: your programs have used up the file watchers one user may have. Close some (editors use the most), or raise fs.inotify.max_user_instances.";
      return "The accessibility bus did not start.";
    });
    start("/usr/libexec/at-spi2-registryd", [], env);
    start("pipewire", [], env);
    await new Promise((r) => setTimeout(r, 200));
    start("wireplumber", [], env);
    const size = `${opts.width ?? 1280}x${opts.height ?? 800}`;
    start("gnome-shell", ["--headless", "--wayland", "--no-x11", "--virtual-monitor", size, "--wayland-display", WAYLAND], env, false, join(root, "shell.log"));
    await waitFor(() => existsSync(join(run, WAYLAND)) && busHasName(busAddress, "org.gnome.Mutter.RemoteDesktop"), 20_000, "gnome-shell did not start.");
    // With Fry's overlay, wait until the shell has finished starting and left the overview, so
    // the first click lands on a window and not on the overview's preview of it.
    if (uuids.includes("fry-live@fry.dev") && opts.waitForDesktop !== false) {
      let calm = 0;
      await waitFor(() => (calm = shellSettled(busAddress) ? calm + 1 : 0) >= 4, 15_000, "gnome-shell did not finish starting.");
    }
  } catch (error) {
    await stop();
    throw error;
  }
  const appEnv: NodeJS.ProcessEnv = { ...env, WAYLAND_DISPLAY: WAYLAND, GDK_BACKEND: "wayland", NO_AT_BRIDGE: "0", GTK_A11Y: "atspi" };
  return {
    env: { ...appEnv, FRY_LIVE_PRIVATE_SESSION: busAddress },
    busAddress,
    root,
    launch: (command, args = [], o = {}) => start(command, args, appEnv, o.output === true),
    stop,
  };
}

/** Stop whatever still runs in a private session: only what has exactly this session's own runtime folder. */
export function stopAllIn(run: string, signal: "SIGTERM" | "SIGKILL"): number {
  let stopped = 0;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(`XDG_RUNTIME_DIR=${run}`)) continue;
      process.kill(Number(name), signal);
      stopped++;
    } catch {
      // another user's, or already gone
    }
  }
  return stopped;
}

/** Compile an extension's settings schemas in place, as `gnome-extensions install` does. */
export function compileSchemas(extensionDir: string): void {
  const schemas = join(extensionDir, "schemas");
  if (existsSync(schemas)) execFileSync("glib-compile-schemas", [schemas], { stdio: "ignore", timeout: 10_000 });
}

function shellSettled(address: string): boolean {
  try {
    const out = execFileSync("gdbus", ["call", "--address", address, "--dest", "dev.fry.Live.Shell", "--object-path", "/dev/fry/Live/Shell", "--method", "dev.fry.Live.Shell.State"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    return out.includes('"startingUp":false') && out.includes('"overview":false');
  } catch {
    return false;
  }
}

function busHasName(address: string, name: string): boolean {
  try {
    const out = execFileSync("gdbus", ["call", "--address", address, "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.NameHasOwner", name], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    return out.includes("true");
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms: number, message: string | (() => string)): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(typeof message === "string" ? message : message());
    await new Promise((r) => setTimeout(r, 100));
  }
}
