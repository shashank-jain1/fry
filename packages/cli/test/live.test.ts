import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, Session, type SessionEvent } from "@fry/core";
import { forgetLive, restoreTokenPath } from "@fry/live";
import { afterEach, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import { liveControl } from "../src/live-command.js";

// Phase 8 §12: /live and `fry live` on a terminal's session, with an in-memory helper.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const setup = () => {
  const dataDir = mkdtempSync(join(tmpdir(), "fry-live-cli-"));
  dirs.push(dataDir);
  const helper = new FakeHelper([mailApp()]);
  const notices: string[] = [];
  const control = liveControl({ dataDir, helper, notice: (t) => notices.push(t) });
  const provider = new ScriptedProvider();
  const log = new EventLog(":memory:");
  const make = () => Session.create({ log, provider, model: TEST_MODEL, cwd: "/repo", version: "test", snapshot: () => ({ cwd: "/repo" }), instructions: false, tools: [], mode: "auto" });
  return { dataDir, helper, notices, control, provider, log, make };
};

describe("live control on a terminal", () => {
  it("starts on /live <apps>, adds the tools and the prompt section, and takes them away on stop", async () => {
    const { control, make, provider, log } = setup();
    const session = make();
    expect((await control.command("pause", session)).text).toMatch(/off/);
    expect((await control.command("", session)).text).toMatch(/Name the apps/);
    const started = await control.command("geary", session);
    expect(started.level).toBe("success");
    expect(started.text).toContain("Fry Live is on for geary");
    expect(session.toolNames).toEqual(["live_act", "live_apps", "live_look"]);
    expect(control.status()).toBe("live · geary · 0 actions");
    provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, { text: "I see a draft." });
    await session.prompt("look at my mail");
    expect(provider.requests[0]?.system).toContain("# Live control");
    expect(control.status()).toBe("live · geary · 0 actions");
    expect((await control.command("apps geary,files", session)).text).toBe("Fry may now use geary, files.");
    expect((await control.command("stop", session)).text).toMatch(/stopped/);
    expect(session.toolNames).toEqual([]);
    expect(control.status()).toBeUndefined();
    session.close();
    log.close();
  });

  it("stops the model when the user takes over, and follows the terminal to a new session", async () => {
    const { control, make, helper, notices, log } = setup();
    const first = make();
    await control.command("all", first);
    let aborted = 0;
    const abort = first.abort.bind(first);
    first.abort = () => {
      aborted++;
      abort();
    };
    helper.emit({ event: "user-input", idleMs: 2 });
    expect(aborted).toBe(1);
    expect(notices.at(-1)).toMatch(/paused: you used the mouse or keyboard/);
    expect(control.status()).toBe("live · paused (you used the mouse or keyboard) — /live resume");
    expect((await control.command("resume", first)).text).toBe("Live control resumed.");
    const second = make();
    control.switched(first, second);
    expect(first.toolNames).toEqual([]);
    expect(second.toolNames).toContain("live_act");
    // Sharing stopped from GNOME's own indicator: the tools go.
    helper.emit({ event: "input-ended" });
    await new Promise((r) => setTimeout(r, 0));
    expect(second.toolNames).toEqual([]);
    expect(notices.at(-1)).toBe("Live control stopped: screen sharing was stopped from the desktop.");
    first.close();
    second.close();
    log.close();
  });

  it("keeps the portal's restore token private, and forgets it", async () => {
    const { control, make, log, dataDir, provider } = setup();
    const session = make();
    await control.command("geary", session);
    const asked: string[] = [];
    session.subscribe((e: SessionEvent) => {
      if (e.type === "permission.requested") {
        asked.push(e.request.title);
        session.respond(e.request.callId, { decision: "allow-once" });
      }
    });
    // Typing needs input, which on a desktop is the portal's dialog; it returns the token.
    provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "type", ref: "e1", text: "hi" }] } }] }, { text: "typed" });
    await session.prompt("type hi");
    expect(asked).toEqual(['geary: type "hi" into text "To"']);
    expect(statSync(restoreTokenPath(dataDir)).mode & 0o777).toBe(0o600);
    expect(forgetLive(dataDir)).toBe(true);
    expect(forgetLive(dataDir)).toBe(false);
    writeFileSync(restoreTokenPath(dataDir), "old\n");
    await control.close();
    session.close();
    log.close();
  });
});
