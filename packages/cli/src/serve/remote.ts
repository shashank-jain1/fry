import { isHere, isOffline } from "../offline.js";
import { networkInterfaces } from "node:os";
import type { Session } from "@fry/core";
import type { RemoteControl } from "@fry/tui";
import { webRoot } from "./command.js";
import type { GuiHost } from "./host.js";
import type { GuiSessionHandle } from "./live.js";
import { GuiServer } from "./server.js";

/** An address on this computer that a phone on the same network can reach. */
export function lanAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return undefined;
}

/**
 * /remote (Phase 7 §9): a GUI server on the TUI's own session. `host` is everything a GUI host
 * has except the sessions; `handleFor` wraps the session the terminal has now.
 */
export function remoteControl(host: Omit<GuiHost, "kind" | "open" | "fixed">, initial: () => Session, handleFor: (session: Session) => GuiSessionHandle): RemoteControl {
  let server: GuiServer | undefined;
  let current: Session | undefined;
  let link: string | undefined;
  return {
    async start(opts) {
      if (server) return { url: link ?? "", host: server.address.host };
      current = initial();
      const listen = opts.host ?? "127.0.0.1";
      if (isOffline() && !isHere(listen)) throw new Error("Offline mode: /remote serves this computer only. Leave --host out.");
      const s = new GuiServer(
        { ...host, kind: "remote", fixed: () => handleFor(current ?? initial()) },
        { staticDir: webRoot(), host: listen },
      );
      const url = await s.start();
      server = s;
      // On all interfaces the link names this computer's network address, for the phone.
      const wildcard = listen === "0.0.0.0" || listen === "::";
      const lan = wildcard ? lanAddress() : undefined;
      link = lan ? s.link(lan) : url;
      return { url: link, host: wildcard && lan ? lan : listen };
    },
    async stop() {
      const s = server;
      server = undefined;
      link = undefined;
      await s?.stop();
    },
    running: () => server !== undefined,
    viewers: () => server?.viewers() ?? 0,
    switched(previousId, session) {
      current = session;
      void server?.replaceFixed(previousId, handleFor(session));
    },
    url: () => link,
  };
}
