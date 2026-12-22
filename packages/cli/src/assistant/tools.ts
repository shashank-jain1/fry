import { type AnyTool, ToolError } from "@fry/core";
import type { MediaKey, PowerAction, SystemControl } from "./system.js";
import { sayLength } from "./quick.js";

export interface PcToolHost {
  system: SystemControl;
  timers: { add(ms: number, about?: string): void; list(): { due: number; about?: string }[]; clear(): number };
  notify(title: string, body: string): void;
}

const ENDS: Record<string, PowerAction> = { sleep: "sleep", shutdown: "shutdown", restart: "restart", logout: "logout" };
const MEDIA = new Set<string>(["play", "pause", "toggle", "next", "previous"]);

/** The computer itself, for the model: what quick commands do, when the words were not one (Phase 10 §5). */
export function pcTool(host: PcToolHost): AnyTool {
  return {
    name: "pc",
    description:
      "Control the computer itself: volume, music, timers, opening a web page in the browser, battery, notifications, locking and power. Faster than live control for these. Use live_apps to open apps, and live_act to work inside them.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["volume", "mute", "unmute", "play", "pause", "next", "previous", "open_url", "timer", "timers", "cancel_timers", "battery", "notify", "lock", "sleep", "logout", "restart", "shutdown"] },
        percent: { type: "number", description: "volume: the volume wanted, 0 to 100" },
        change: { type: "number", description: "volume: how much louder (or, negative, quieter), in percent" },
        url: { type: "string", description: "open_url: an http or https address" },
        seconds: { type: "number", description: "timer: how long from now" },
        text: { type: "string", description: "timer: what it is about. notify: the message" },
      },
      required: ["action"],
    },
    kind: "exec",
    describe: (a: { action: string; url?: string; percent?: number; change?: number; seconds?: number; text?: string }) => {
      const detail = a.url ?? (a.percent !== undefined ? `${a.percent}%` : a.change !== undefined ? `${a.change > 0 ? "+" : ""}${a.change}%` : a.seconds !== undefined ? sayLength(a.seconds * 1000) : "");
      const title = `${a.action.replace("_", " ")}${detail ? ` ${detail}` : ""}`;
      // A long address could carry data out: it is asked about like the web_fetch tool's.
      const gate = ENDS[a.action] ? "it ends what is running on this computer" : a.action === "open_url" && (a.url ?? "").length > 200 ? "the address is very long and could carry your data to that site" : undefined;
      return { subject: title, paths: [], title: `Computer: ${title}`, ...(gate ? { gate } : {}) };
    },
    async execute(a: { action: string; url?: string; percent?: number; change?: number; seconds?: number; text?: string }) {
      const { system, timers } = host;
      try {
        if (a.action === "volume") {
          if (a.percent === undefined && a.change === undefined) throw new ToolError("volume needs percent or change.");
          const now = await system.volume(a.percent !== undefined ? { to: a.percent } : { by: a.change! });
          return { content: now === undefined ? "Done." : `The volume is ${now}%.` };
        }
        if (a.action === "mute" || a.action === "unmute") {
          await system.volume({ mute: a.action === "mute" });
          return { content: "Done." };
        }
        if (MEDIA.has(a.action)) {
          await system.media(a.action as MediaKey);
          return { content: "Done." };
        }
        if (a.action === "open_url") {
          if (!a.url) throw new ToolError("open_url needs url.");
          await system.openUrl(a.url);
          return { content: `Opened ${a.url} in the browser.` };
        }
        if (a.action === "timer") {
          if (!a.seconds || a.seconds < 1 || a.seconds > 7 * 86_400) throw new ToolError("timer needs seconds, at most a week.");
          timers.add(a.seconds * 1000, a.text);
          return { content: `A timer is set for ${sayLength(a.seconds * 1000)}. It is spoken when it is due.` };
        }
        if (a.action === "timers") return { content: timers.list().map((t) => `${sayLength(t.due - Date.now())} left${t.about ? `: ${t.about}` : ""}`).join("\n") || "No timers." };
        if (a.action === "cancel_timers") return { content: `Cancelled ${timers.clear()}.` };
        if (a.action === "battery") {
          const b = await system.battery();
          return { content: b ? `${b.percent}%, ${b.charging ? "plugged in" : "on battery"}` : "This computer has no battery." };
        }
        if (a.action === "notify") {
          host.notify("Fry", a.text ?? "");
          return { content: "Shown." };
        }
        await system.power(a.action === "lock" ? "lock" : ENDS[a.action]!);
        return { content: "Done." };
      } catch (error) {
        throw error instanceof ToolError ? error : new ToolError(error instanceof Error ? error.message : String(error));
      }
    },
  };
}
