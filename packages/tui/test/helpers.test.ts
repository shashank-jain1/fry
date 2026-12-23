import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, Session, type SessionOptions, type StreamRequest } from "@fry/core";
import { describe, expect, it } from "vitest";
import { SIM_MODEL, SimProvider, type SimReply } from "../../core/test/sim-provider.js";
import { ChatApp, PALETTE, Theme } from "../src/index.js";
import { CaptureTerminal } from "./capture-terminal.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });

function setup(main: SimReply[], helper: SimReply[], over: Partial<SessionOptions> = {}, fullscreen = true) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "fry-tui-helpers-")));
  writeFileSync(join(cwd, "a.txt"), "a\n");
  git(cwd, "init", "-q");
  git(cwd, "config", "core.autocrlf", "false");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "first");
  const asked: StreamRequest[] = [];
  const provider = new SimProvider((req) => {
    const [first] = req.messages;
    const isHelper = first?.role === "user" && first.text.includes("HELPER TASK");
    if (isHelper) asked.push(req);
    return (isHelper ? helper : main).shift() ?? { text: "Nothing more." };
  });
  const log = new EventLog(":memory:");
  const base = { log, provider, cwd, version: "test", snapshot: () => ({}), instructions: false as const, jobPollMs: 0, mode: "full" as const, helpers: { background: true, dataDir: mkdtempSync(join(tmpdir(), "fry-tui-data-")), checks: [] }, ...over };
  const session = Session.create({ ...base, model: SIM_MODEL });
  const terminal = new CaptureTerminal(110, 40);
  const app = new ChatApp({
    terminal,
    session,
    provider,
    log,
    version: "test",
    cwd,
    theme: new Theme(PALETTE, "truecolor"),
    fullscreen,
    approvalDelayMs: 0,
    newSession: (model) => Session.create({ ...base, model }),
    openSession: (id, model) => Session.resume(id, { ...base, model }),
  });
  return { cwd, session, terminal, app, asked, file: () => readFileSync(join(cwd, "a.txt"), "utf8") };
}

const start: SimReply = {
  calls: [{ name: "task", args: { agent: "general", description: "change a", prompt: "HELPER TASK: change a.txt so that it says b, and tell me in one sentence what you did.", owns: ["a.txt"], done: "a.txt says b" } }],
};
const bash = (command: string): SimReply => ({ calls: [{ name: "bash", args: { command } }] });

async function screen(terminal: CaptureTerminal): Promise<string> {
  await new Promise((r) => setTimeout(r, 60));
  await terminal.flush();
  return terminal.lines().join("\n");
}

async function until(what: () => unknown | Promise<unknown>): Promise<void> {
  for (const end = Date.now() + 8000; !(await what()); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error("It did not happen in time.");
}

describe("helpers in the terminal", () => {
  for (const fullscreen of [true, false]) {
    it(`shows one at work, opens it, sends it a message, and says how it ended (${fullscreen ? "full screen" : "inline"})`, async () => {
      const { app, session, terminal, asked, file } = setup([start, { text: "It has begun." }], [bash("sleep 0.7"), bash("echo b > a.txt")], {}, fullscreen);
      void app.run();
      app.submit("go");
      await until(async () => (await screen(terminal)).includes("bash sleep 0.7"));
      expect(await screen(terminal)).toMatch(/Helpers 1 at work.*\n ● t1 change a .*bash sleep 0\.7/);

      app.submit("/helpers t1");
      const open = await screen(terminal);
      expect(open).toContain("a message for this helper");
      expect(open).toContain("sleep 0.7");
      terminal.input("be quick");
      terminal.input("\r");
      await until(async () => (await screen(terminal)).includes("t1 gets it at its next step."));
      terminal.input("\x1b");
      expect(await screen(terminal)).not.toContain("a message for this helper");

      await session.settled();
      expect(JSON.stringify(asked[1]!.messages)).toContain("be quick");
      const end = await screen(terminal);
      expect(end).toContain("✓ t1 (change a) is done · brought in: a.txt +1 −1");
      // Fry's own words to the model are not shown as the user's, and the panel is gone.
      expect(end).not.toContain("What came back is above");
      expect(end).not.toContain("at work");
      expect(file()).toBe("b\n");
      app.stop();
    });
  }

  it("esc stops the turn only; esc again stops the helpers", async () => {
    const { app, session, terminal } = setup([start, bash("sleep 9")], [bash("sleep 9")]);
    void app.run();
    app.submit("go");
    await until(() => session.helpersAtWork[0]?.doing?.startsWith("bash sleep") && session.busy);
    terminal.input("\x1b");
    await until(() => !session.busy);
    expect(session.helpersAtWork).toHaveLength(1);
    expect(await screen(terminal)).toContain("t1 still works. Esc again stops it, too.");
    terminal.input("\x1b");
    await until(() => session.helpersAtWork.length === 0);
    expect(await screen(terminal)).toContain("Stopped t1.");
    app.stop();
  });

  it("keeps a helper's question on screen when the turn ends", async () => {
    const { app, session, terminal } = setup([start, { text: "Over." }], [bash("touch x")], { mode: "ask" });
    void app.run();
    app.submit("go");
    await until(() => !session.busy && session.pendingApprovals.length > 0);
    expect(await screen(terminal)).toContain("[t1 general] $ touch x");
    session.stopHelpers();
    await session.settled();
    expect(await screen(terminal)).not.toContain("touch x\n");
    app.stop();
  });
});
