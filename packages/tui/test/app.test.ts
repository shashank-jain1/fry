import { EventLog, type ModelInfo, Session, type SessionOptions } from "@fry/core";
import { PiProvider } from "@fry/providers";
import { describe, expect, it } from "vitest";
import { ChatApp, PALETTE, renderTranscript, Theme } from "../src/index.js";
import { CaptureTerminal } from "./capture-terminal.js";

const CLEAR_SCREEN = "\x1b[2J";
const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

function setup(columns = 100, rows = 40) {
  const provider = new PiProvider({ version: "test", demoTokensPerSecond: 4_000 });
  const log = new EventLog(":memory:");
  const base: Omit<SessionOptions, "model"> = { log, provider, cwd: "/home/user/project", version: "test", snapshot: () => ({ cwd: "/home/user/project" }) };
  const model = provider.resolveModel("demo")!;
  const session = Session.create({ ...base, model });
  const terminal = new CaptureTerminal(columns, rows);
  const theme = new Theme(PALETTE, "truecolor");
  const app = new ChatApp({
    terminal,
    session,
    provider,
    log,
    version: "test",
    cwd: "/home/user/project",
    theme,
    newSession: (m: ModelInfo) => Session.create({ ...base, model: m }),
    openSession: (id: string, m: ModelInfo) => Session.resume(id, { ...base, model: m }),
  });
  return { app, session, terminal, log, theme };
}

const idle = (session: Session) =>
  new Promise<void>((resolve) => {
    const off = session.subscribe((e) => {
      if (e.type === "turn.idle") {
        off();
        resolve();
      }
    });
  });

/** Let pending renders (scheduled on nextTick) reach the terminal. */
async function settle(terminal: CaptureTerminal): Promise<void> {
  // Frames are coalesced to at most one per 16ms, so give the last one time to land.
  await new Promise((r) => setTimeout(r, 60));
  await terminal.flush();
}

describe("ChatApp", () => {
  it("draws the banner, editor and status line on start", async () => {
    const { app, terminal } = setup();
    void app.run();
    await settle(terminal);
    const screen = terminal.lines().join("\n");
    expect(screen).toContain("███████ ██████");
    expect(screen).toContain("fry-demo");
    expect(screen).toContain("/home/user/project");
    expect(screen).toMatch(/ctx .* 0% of 200k/);
    app.stop();
  });

  it("streams a reply with differential frames only: no screen clears, every frame synchronized", async () => {
    const { app, session, terminal } = setup();
    void app.run();
    await settle(terminal);
    const startIndex = terminal.writes.length;

    const done = idle(session);
    app.submit("show me what you can render");
    await done;
    await settle(terminal);

    const streamed = terminal.writes.slice(startIndex).join("");
    const frames = streamed.split(SYNC_BEGIN).length - 1;
    expect(frames).toBeGreaterThan(3);
    expect(streamed.split(SYNC_END).length - 1).toBe(frames);
    expect(streamed).not.toContain(CLEAR_SCREEN);

    const screen = terminal.lines().join("\n");
    expect(screen).toContain("› show me what you can render");
    expect(screen).toContain("Hello from Fry");
    expect(screen).toContain("│ Claude │");
    expect(screen).toMatch(/fry-demo · [\d.]+m?s · \d+ in · \d+ out/);
    app.stop();
  });

  it("keeps a reply taller than the screen flicker-free", async () => {
    const { app, session, terminal } = setup(80, 20);
    void app.run();
    await settle(terminal);
    const startIndex = terminal.writes.length;

    for (const text of ["first question", "second question"]) {
      const done = idle(session);
      app.submit(text);
      await done;
    }
    await settle(terminal);
    const streamed = terminal.writes.slice(startIndex).join("");
    expect(streamed).not.toContain(CLEAR_SCREEN);
    // The finished transcript is intact in scrollback, top to bottom.
    const all = terminal.lines().join("\n");
    expect(all.indexOf("› first question")).toBeLessThan(all.indexOf("› second question"));
    expect(all).toContain("That's message 2 in this session.");
    app.stop();
  });

  it("replays a session exactly as it was drawn live", async () => {
    const { app, session, log, theme } = setup();
    void app.run();
    for (const text of ["one", "two"]) {
      const done = idle(session);
      app.submit(text);
      await done;
    }
    const live = app.transcriptLines(100);
    const replayed = renderTranscript(theme, log.events(session.id), 100, { showThinking: () => false });
    expect(replayed).toEqual(live);
    app.stop();
  });

  it("interrupts the reply on esc and keeps what was written", async () => {
    const { app, session, terminal } = setup();
    void app.run();
    let pressed = false;
    session.subscribe((e) => {
      if (e.type === "assistant.delta" && e.kind === "text" && !pressed) {
        pressed = true;
        terminal.input("\x1b");
      }
    });
    const done = idle(session);
    app.submit("start something long");
    await done;
    await settle(terminal);

    const last = session.events().at(-1);
    expect(last?.type === "assistant.message" && last.stopReason).toBe("aborted");
    expect(terminal.lines().join("\n")).toContain("Interrupted");
    app.stop();
  });

  it("queues a message typed while a reply is streaming", async () => {
    const { app, session } = setup();
    void app.run();
    const done = idle(session);
    app.submit("first");
    app.submit("second");
    expect(session.queued).toEqual(["second"]);
    await done;
    const users = session.events().filter((e) => e.type === "user.message");
    expect(users).toHaveLength(2);
    app.stop();
  });

  it("handles slash commands without sending them to the model", async () => {
    const { app, session, terminal } = setup();
    void app.run();
    app.submit("/help");
    app.submit("/effort high");
    app.submit("/nonsense");
    await settle(terminal);
    const screen = terminal.lines().join("\n");
    expect(screen).toContain("/sessions");
    expect(screen).toContain("Effort set to high.");
    expect(screen).toContain("Unknown command /nonsense");
    expect(session.effort).toBe("high");
    expect(session.events().some((e) => e.type === "user.message")).toBe(false);
    app.stop();
  });

  it("starts a new session with /new and quits on ctrl+c twice", async () => {
    const { app, session, terminal } = setup();
    const running = app.run();
    const done = idle(session);
    app.submit("hello");
    await done;
    app.submit("/new");
    await settle(terminal);
    expect(terminal.lines().join("\n")).toContain("New session started.");

    terminal.input("\x03");
    terminal.input("\x03");
    await expect(running).resolves.toBeUndefined();
  });
});
