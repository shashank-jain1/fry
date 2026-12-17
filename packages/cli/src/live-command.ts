import type { Session } from "@fry/core";
import { type FryLive, type HelperApi, type LiveConfig, parseApps, startLive } from "@fry/live";
import type { LiveControl } from "@fry/tui";

const SUBCOMMANDS = new Set(["pause", "resume", "stop", "apps", "status"]);
const GROUP = "live";

export interface LiveControlOptions {
  dataDir: string;
  config?: LiveConfig;
  /** fry live --test-session: drive a new private GNOME session, not the desktop. */
  testSession?: boolean;
  /** Where to say things outside a command's answer (the helper stopped, a pause). */
  notice?(text: string): void;
  /** A helper already running (tests). */
  helper?: HelperApi;
}

/**
 * Fry Live for one terminal (Phase 8 §12): starts on `/live <apps>` or `fry live`, adds the
 * live tools to the session shown, and takes them away again when it stops.
 */
export function liveControl(opts: LiveControlOptions): LiveControl & { running(): boolean } {
  let live: FryLive | undefined;
  let session: Session | undefined;
  const listeners: (() => void)[] = [];
  const changed = () => {
    for (const l of listeners) l();
  };

  const end = async () => {
    const was = live;
    live = undefined;
    session?.detachTools(GROUP);
    changed();
    await was?.close();
  };

  const start = async (apps: string[] | "all", target: Session) => {
    const started = await startLive({
      dataDir: opts.dataDir,
      apps,
      ...(opts.config ? { config: opts.config } : {}),
      ...(opts.testSession ? { testSession: true } : {}),
      ...(opts.helper ? { helper: opts.helper } : {}),
      imagesAllowed: () => session?.model.images === true,
      onStatus: (s) => {
        changed();
        // Stopped from the desktop or the helper died: the tools go with it.
        if (s.state === "stopped" && live) {
          opts.notice?.(`Live control stopped${s.reason && s.reason !== "stopped" ? `: ${s.reason}` : ""}.`);
          void end();
        }
      },
      onPause: (reason) => {
        // The user has the mouse or keyboard: Fry stops at once and waits.
        session?.abort();
        opts.notice?.(`Live control paused: ${reason}. /live resume when Fry should carry on.`);
      },
    });
    live = started;
    session = target;
    target.attachTools(GROUP, started.tools, started.prompt);
    changed();
    const where = started.privateSession
      ? `a private test session (nothing on your desktop). Apps open there with live_apps; its screen is ${started.privateSession.env.WAYLAND_DISPLAY}.`
      : "your desktop. The first action shows GNOME's screen-sharing dialog: choose Share and turn on remote interaction. Moving the mouse or typing pauses Fry; Esc stops a turn.";
    return `Fry Live is on for ${apps === "all" ? "all apps" : apps.join(", ")}, on ${where} Fry always asks before sending, deleting, paying or changing settings.`;
  };

  return {
    running: () => live !== undefined,
    async command(arg, target) {
      const word = arg.trim().split(/\s+/)[0] ?? "";
      if (!live) {
        if (SUBCOMMANDS.has(word)) return { level: "info", text: "Live control is off. /live <apps|all> starts it, e.g. /live firefox,files." };
        const apps = arg.trim() ? parseApps(arg) : opts.config?.apps;
        if (!apps || (apps !== "all" && apps.length === 0)) return { level: "info", text: "Name the apps Fry may use: /live firefox,files, or /live all." };
        return { level: "success", text: await start(apps, target) };
      }
      if (!SUBCOMMANDS.has(word)) return { level: "info", text: "Live control is already on. /live apps <a,b> changes the apps; /live stop ends it." };
      if (word === "stop") {
        await end();
        return { level: "info", text: "Live control stopped; the live tools are gone from this session." };
      }
      return { level: "info", text: await live.command(arg) };
    },
    status: () => live?.statusText(),
    onChange: (listener) => void listeners.push(listener),
    switched(previous, next) {
      if (!live) return;
      previous.detachTools(GROUP);
      next.attachTools(GROUP, live.tools, live.prompt);
      session = next;
    },
    close: end,
  };
}
