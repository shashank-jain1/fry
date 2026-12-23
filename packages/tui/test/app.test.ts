import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AnyTool,
  type CommandInfo,
  type SkillInfo,
  parseWorkflow,
  startWorkflow,
  type WorkflowHost,
  EventLog,
  type LoggedEvent,
  type ModelInfo,
  type ModelProvider,
  type Part,
  type PermissionMode,
  Session,
  type SessionEvent,
  type SessionOptions,
  type StreamEvent,
  type StreamRequest,
  type TodoItem,
} from "@fry/core";
import { PiProvider } from "@fry/providers";
import { MemoryStore } from "@fry/core";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { Container } from "@earendil-works/pi-tui";
import { type WorkflowLauncher } from "../src/app.js";
import { ChatApp, PALETTE, renderTranscript, splitAttachments, Theme, ToolCardView, TranscriptBuilder, turnSummary } from "../src/index.js";
import { CaptureTerminal } from "./capture-terminal.js";

const CLEAR_SCREEN = "\x1b[2J";
const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

function setup(columns = 100, rows = 40, fullscreen = false) {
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
    ...(fullscreen ? { fullscreen: true } : {}),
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
    expect(screen).toContain("Fry demo (offline)");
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
    expect(screen).toMatch(/fry-demo · [\d.]+m?s · [\d.]+k? in · [\d.]+k? out/);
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

  it("draws what was checked under the reply, in colour, the same when replayed", () => {
    const theme = new Theme(PALETTE, "truecolor");
    const at = { sessionId: "s", ts: 1 };
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 };
    const reply = (seq: number, text: string) => ({ ...at, seq, type: "assistant.message" as const, model: "m", parts: [{ type: "text" as const, text }], usage, stopReason: "stop" as const, durationMs: 1 });
    const proof = { verdict: "unchecked" as const, files: [], added: 1, removed: 0, checks: [] };
    const lines = renderTranscript(theme, [
      { ...at, seq: 1, type: "user.message", text: "go" },
      reply(2, "Done."),
      { ...at, seq: 3, type: "work.returned", reason: "proof", text: "Run them, please." },
      reply(4, "Really done."),
      { ...at, seq: 5, type: "turn.proof", proof, line: { tone: "warn", text: "! not checked · 1 file, +1 −0" } },
      { ...at, seq: 6, type: "turn.ended", reason: "done" },
    ], 60, { showThinking: () => false });
    const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());
    expect(plain).toContain("  ↩ Not checked yet, so Fry sent it back");
    expect(plain.at(-1)).toBe("  ! not checked · 1 file, +1 −0");
    // What Fry told the model is not for the user.
    expect(plain.join("\n")).not.toContain("Run them, please.");
  });

  it("fills the whole terminal in full-screen mode, with the input pinned at the bottom", async () => {
    const { app, session, terminal } = setup(100, 30, true);
    const running = app.run();
    await settle(terminal);
    const startup = terminal.writes.join("");
    expect(startup).toContain("\x1b[?1049h");
    let rows = terminal.visible();
    expect(rows).toHaveLength(30);
    expect(rows[29]).toMatch(/fry\s+◆ Fry demo \(offline\)/);
    expect(rows[26]).toMatch(/^─+$/);
    expect(rows.slice(0, 10).join("\n")).toContain("███████ ██████");

    const done = idle(session);
    app.submit("hello there");
    await done;
    await settle(terminal);
    rows = terminal.visible();
    // The reply scrolled the banner away; the editor and status line did not move.
    expect(rows[29]).toContain("◆ Fry demo (offline)");
    expect(rows[26]).toMatch(/^─+$/);
    expect(rows.join("\n")).toContain("Ask me to look around");
    expect(rows.join("\n")).not.toContain("███████ ██████");
    // Entering full screen clears it once; streaming the reply never does.
    expect(terminal.writes.join("").slice(startup.length)).not.toContain("\x1b[2J");

    // Quitting leaves full screen and prints the conversation, without the input box or status line.
    terminal.input("\x03");
    terminal.input("\x03");
    await running;
    await terminal.flush();
    const after = terminal.writes.join("");
    expect(after.lastIndexOf("\x1b[?1049l")).toBeGreaterThan(after.lastIndexOf("\x1b[?1049h"));
    const tail = terminal.visible().join("\n");
    expect(tail).toContain("Ask me to look around");
    expect(tail).not.toContain("◆ Fry demo (offline)  »");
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

    const last = session.events().filter((e) => e.type !== "turn.ended").at(-1);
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

  it("gives waiting messages back on esc and with up, and holds a /next one for later", async () => {
    const { app, session, terminal } = setup();
    void app.run();
    const done = idle(session);
    app.submit("first");
    app.submit("second thought");
    app.submit("/next and then this");
    await settle(terminal);
    const screen = terminal.lines().join("\n");
    expect(screen).toContain("↳ at the next step: second thought");
    expect(screen).toContain("↳ after this: and then this · ↑ to edit");
    terminal.input("\x1b[A");
    expect(session.queued).toEqual(["second thought"]);
    terminal.input("\x1b");
    await done;
    await settle(terminal);
    expect(session.queued).toEqual([]);
    expect(session.events().filter((e) => e.type === "user.message")).toHaveLength(1);
    expect(terminal.lines().join("\n")).toMatch(/second thought[\s\S]*and then this/);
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

  it("turns unrestricted mode on only when it is confirmed, and leaves it with the usual key order", async () => {
    const { app, session } = setup();
    void app.run();
    app.submit("/mode unrestricted");
    expect(session.mode).toBe("ask");
    app.submit("/mode unrestricted yes");
    expect(session.mode).toBe("unrestricted");
    app.submit("/mode ask");
    expect(session.mode).toBe("ask");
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

// ── tool calls, approvals and input modes, with a scripted model and fake tools ──

const SCRIPTED: ModelInfo = { provider: "test", id: "scripted", name: "Scripted", contextWindow: 100_000, maxOutput: 8_000, reasoning: false };

interface Step {
  thinking?: string;
  text?: string;
  calls?: { name: string; args: Record<string, unknown> }[];
  /** Keep the reply open until this resolves, after its text and calls. */
  hold?: Promise<void>;
}

/** Plays back one scripted reply per model call. */
class ScriptedProvider implements ModelProvider {
  readonly requests: StreamRequest[] = [];
  private steps: Step[] = [];
  private seq = 0;

  queue(...steps: Step[]): this {
    this.steps.push(...steps);
    return this;
  }

  listModels(): ModelInfo[] {
    return [SCRIPTED];
  }

  resolveModel(ref: string): ModelInfo | undefined {
    return ref === "test/scripted" || ref === "scripted" ? SCRIPTED : undefined;
  }

  async isConfigured(): Promise<boolean> {
    return true;
  }

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    this.requests.push(request);
    const step = this.steps.shift() ?? { text: "(no script)" };
    const parts: Part[] = [];
    const pause = () => new Promise((r) => setTimeout(r, 1));
    for (const kind of ["thinking", "text"] as const) {
      const body = step[kind];
      if (!body) continue;
      parts.push({ type: kind, text: body });
      for (const chunk of body.match(/.{1,8}/gs) ?? []) {
        await pause();
        yield { type: kind, delta: chunk };
      }
    }
    for (const c of step.calls ?? []) {
      const id = `call_${++this.seq}`;
      yield { type: "toolcall.start", id, name: c.name };
      await pause();
      const part = { type: "toolCall" as const, id, name: c.name, args: c.args };
      parts.push(part);
      yield { type: "toolcall", call: part };
    }
    if (step.hold) await step.hold;
    const usage = { input: 100, output: 20, cacheRead: 300, cacheWrite: 0, cost: 0.001 };
    yield { type: "done", result: { parts, usage, stopReason: step.calls?.length ? "toolUse" : "stop" } };
  }
}

/** Released by the test, to hold a tool call while the screen is checked. */
class Gate {
  private release?: () => void;
  readonly opened = new Promise<void>((r) => {
    this.release = r;
  });
  open(): void {
    this.release?.();
  }
}

function fakeTools(gate?: Gate): AnyTool[] {
  const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });
  return [
    {
      name: "read",
      description: "Read a file",
      kind: "read",
      parameters: object({ path: { type: "string" } }, ["path"]),
      describe: (args: { path: string }, state) => ({ subject: args.path, paths: [join(state.root, args.path)], title: `Read ${args.path}` }),
      execute: async (args: { path: string }) => {
        if (args.path.startsWith("slow")) await gate?.opened;
        return { content: "1\tconst a = 1;", details: { path: args.path, lines: 84, total: 84, offset: 1 } };
      },
    },
    {
      name: "edit",
      description: "Edit a file",
      kind: "write",
      parameters: object({ path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, ["path", "old_string", "new_string"]),
      describe: (args: { path: string }, state) => ({ subject: args.path, paths: [join(state.root, args.path)], title: `Edit ${args.path}` }),
      preview: async (args: { old_string: string; new_string: string }) => `- ${args.old_string}\n+ ${args.new_string}`,
      execute: async (args: { path: string; old_string: string; new_string: string }) => ({
        content: `Edited ${args.path}.`,
        details: {
          path: args.path,
          replacements: 1,
          diff: { hunks: [[{ kind: "del", oldNo: 41, text: args.old_string }, { kind: "add", newNo: 41, text: args.new_string }]], added: 1, removed: 1, truncated: false },
        },
      }),
    },
    {
      name: "bash",
      description: "Run a command",
      kind: "exec",
      parameters: object({ command: { type: "string" } }, ["command"]),
      describe: (args: { command: string }) => ({ subject: args.command, paths: [], title: `$ ${args.command}` }),
      execute: async (args: { command: string }, ctx) => {
        ctx.progress("compiling\n");
        ctx.progress("step 1 of 2\nstep 2 of 2\n");
        if (args.command === "wait") await gate?.opened;
        const code = args.command.startsWith("false") ? 1 : 0;
        return { content: `ran ${args.command}${code ? "\n\n[exit code 1]" : ""}`, isError: code !== 0, details: { command: args.command, exitCode: code, timedOut: false, interrupted: false } };
      },
    },
    {
      name: "todo",
      description: "Keep a task list",
      kind: "meta",
      parameters: object({ todos: { type: "array" } }, ["todos"]),
      describe: () => ({ subject: "", paths: [], title: "Update tasks" }),
      execute: async (args: { todos: TodoItem[] }, ctx) => {
        ctx.state.todos = args.todos;
        return { content: "Tasks updated.", details: { todos: args.todos } };
      },
    },
  ] as AnyTool[];
}

/** The scripted model plus an "openai" provider that has no key until one is saved. */
class TwoProviders extends ScriptedProvider {
  saved = false;
  static GPT: ModelInfo = { provider: "openai", id: "gpt-x", name: "GPT X", contextWindow: 200_000, maxOutput: 8_000, reasoning: false };
  override listModels(): ModelInfo[] {
    return [SCRIPTED, TwoProviders.GPT];
  }
  override resolveModel(ref: string): ModelInfo | undefined {
    return ref === "openai/gpt-x" ? TwoProviders.GPT : super.resolveModel(ref);
  }
  override async isConfigured(model?: ModelInfo): Promise<boolean> {
    return model?.provider !== "openai" || this.saved;
  }
}

function setupScripted(options: { mode?: PermissionMode; gate?: Gate; columns?: number; rows?: number; commands?: CommandInfo[]; skills?: SkillInfo[]; workflows?: WorkflowLauncher; fullscreen?: boolean; provider?: ScriptedProvider; app?: Partial<ConstructorParameters<typeof ChatApp>[0]> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fry-tui-"));
  const provider = options.provider ?? new ScriptedProvider();
  const log = new EventLog(":memory:");
  const base: Omit<SessionOptions, "model"> = {
    log,
    provider,
    cwd: dir,
    version: "test",
    snapshot: () => ({ cwd: dir }),
    tools: fakeTools(options.gate),
    instructions: false,
    spillRoot: join(dir, ".spill"),
    ...(options.mode ? { mode: options.mode } : {}),
  };
  const session = Session.create({ ...base, model: SCRIPTED });
  const terminal = new CaptureTerminal(options.columns ?? 100, options.rows ?? 40);
  const theme = new Theme(PALETTE, "truecolor");
  const app = new ChatApp({
    terminal,
    session,
    provider,
    log,
    version: "test",
    cwd: dir,
    theme,
    approvalDelayMs: 0,
    newSession: (m: ModelInfo) => Session.create({ ...base, model: m }),
    openSession: (id: string, m: ModelInfo) => Session.resume(id, { ...base, model: m }),
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.skills ? { skills: options.skills } : {}),
    ...(options.workflows ? { workflows: options.workflows } : {}),
    ...(options.fullscreen ? { fullscreen: true } : {}),
    ...options.app,
  });
  return { app, session, provider, terminal, log, theme, dir };
}

/** Resolves with the first event of a type. */
function next<T extends SessionEvent["type"]>(session: Session, type: T): Promise<Extract<SessionEvent, { type: T }>> {
  return new Promise((resolve) => {
    const off = session.subscribe((e) => {
      if (e.type === type) {
        off();
        resolve(e as Extract<SessionEvent, { type: T }>);
      }
    });
  });
}

const screenText = (terminal: CaptureTerminal) => terminal.lines().join("\n");
const plain = (lines: string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd());

describe("ChatApp with tools", () => {
  it("draws tool cards as they run, and replays them exactly", async () => {
    const { app, session, provider, terminal, log, theme } = setupScripted();
    provider.queue(
      { text: "Let me look.", calls: [{ name: "read", args: { path: "src/a.ts" } }, { name: "read", args: { path: "src/b.ts" } }] },
      { calls: [{ name: "todo", args: { todos: [{ content: "Read", status: "completed" }, { content: "Fix", status: "in_progress" }] } }] },
      { calls: [{ name: "bash", args: { command: "ls" } }] },
      { text: "All done." },
    );
    void app.run();
    await settle(terminal);
    const startIndex = terminal.writes.length;
    const done = idle(session);
    app.submit("fix the bug");
    await done;
    await settle(terminal);

    const streamed = terminal.writes.slice(startIndex).join("");
    expect(streamed).not.toContain(CLEAR_SCREEN);
    const live = app.transcriptLines(100);
    expect(renderTranscript(theme, log.events(session.id), 100, { showThinking: () => false })).toEqual(live);

    const lines = plain(live);
    const first = lines.findIndex((l) => l.startsWith(" ✓ read  src/a.ts"));
    expect(lines[first - 1]).toBe("");
    // Cards of consecutive steps form one compact list: the tool-only replies draw nothing.
    expect(lines.slice(first, first + 4).map((l) => l.replace(/ +\d+ms$/, ""))).toEqual([
      " ✓ read  src/a.ts · 84 lines",
      " ✓ read  src/b.ts · 84 lines",
      " ✓ todo  2 tasks · 1 done",
      "   │ ▸ Fix",
    ]);
    expect(lines[first + 4]).toMatch(/^ ✓ bash {2}ls +\d+ms$/);
    expect(lines.some((l) => l.includes("● All done."))).toBe(true);
    // One footer for the whole turn, under the last reply only.
    const footers = lines.filter((l) => l.includes("scripted ·"));
    expect(footers).toHaveLength(1);
    expect(footers[0]).toMatch(/scripted · [\d.]+m?s · 4 steps · 4 tool calls · 1\.6k in · 80 out · cache 75% · \$0\.004/);
    app.stop();
  });

  it("shows live shell output and keeps one working indicator across steps", async () => {
    const gate = new Gate();
    const { app, session, provider, terminal } = setupScripted({ mode: "full", gate });
    provider.queue({ calls: [{ name: "read", args: { path: "a.ts" } }] }, { calls: [{ name: "bash", args: { command: "wait" } }] }, { text: "Built." });
    void app.run();
    const done = idle(session);
    const running = new Promise<void>((resolve) => {
      const off = session.subscribe((e) => {
        if (e.type === "tool.progress" && e.text.includes("step 2 of 2")) {
          off();
          resolve();
        }
      });
    });
    app.submit("build it");
    await running;
    await settle(terminal);
    const visible = terminal.visible().join("\n");
    expect(visible).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] bash {2}wait/);
    expect(visible).toContain("│ compiling");
    expect(visible).toContain("│ step 2 of 2");
    expect(visible).toMatch(/· step 2 · .*esc to interrupt/);
    gate.open();
    await done;
    await settle(terminal);
    const screen = screenText(terminal);
    expect(screen).toMatch(/✓ bash {2}wait/);
    expect(screen).not.toContain("│ compiling");
    expect(screen).toContain("Built.");
    app.stop();
  });

  it("asks for approval in place of the editor, then runs the call", async () => {
    const { app, session, provider, terminal } = setupScripted();
    provider.queue({ calls: [{ name: "edit", args: { path: "src/a.ts", old_string: "const d = new Date(s)", new_string: "const d = parse(s)" } }] }, { text: "Edited." });
    void app.run();
    const asked = next(session, "permission.requested");
    const done = idle(session);
    app.submit("fix the date");
    await asked;
    await settle(terminal);
    let visible = terminal.visible().join("\n");
    expect(visible).toContain("Fry wants to edit a file");
    expect(visible).toContain("Edit src/a.ts");
    expect(visible).toContain("- const d = new Date(s)");
    expect(visible).toContain('2. Yes, and allow "edit(src/a.ts)" for this session');
    expect(visible).toContain("edit  src/a.ts · awaiting approval");

    terminal.input("\r");
    await done;
    await settle(terminal);
    visible = terminal.visible().join("\n");
    expect(visible).not.toContain("Fry wants to");
    expect(visible).toMatch(/✓ edit {2}src\/a\.ts · \+1 −1/);
    expect(visible).toContain("41 + const d = parse(s)");
    const decided = session.events().find((e) => e.type === "permission.decided");
    expect(decided).toMatchObject({ decision: "allow", by: "user" });
    // The editor has focus again.
    app.submit("/help");
    await settle(terminal);
    expect(screenText(terminal)).toContain("/mode");
    app.stop();
  });

  it("shows the approval panel at the bottom of a full screen and answers it", async () => {
    const { app, session, provider, terminal } = setupScripted({ fullscreen: true, rows: 30 });
    provider.queue({ calls: [{ name: "edit", args: { path: "src/a.ts", old_string: "const d = new Date(s)", new_string: "const d = parse(s)" } }] }, { text: "Edited." });
    void app.run();
    const asked = next(session, "permission.requested");
    const done = idle(session);
    app.submit("fix the date");
    await asked;
    await settle(terminal);
    let rows = terminal.visible();
    expect(rows).toHaveLength(30);
    const screen = rows.join("\n");
    expect(screen).toContain("Fry wants to edit a file");
    expect(screen).toContain("- const d = new Date(s)");
    expect(rows[29]).toContain("◆");
    terminal.input("\r");
    await done;
    await settle(terminal);
    rows = terminal.visible();
    expect(rows.join("\n")).not.toContain("Fry wants to");
    expect(rows.join("\n")).toContain("Edited.");
    expect(rows[29]).toContain("◆");
    app.stop();
  });

  it("/model lists every provider and agent, set up or not, in place of the input box", async () => {
    const provider = new TwoProviders();
    const savedKeys: string[] = [];
    const { app, terminal } = setupScripted({
      provider,
      fullscreen: true,
      rows: 30,
      app: {
        agents: () => [
          { id: "claude", name: "Claude Agent", command: "claude", args: [], source: "known", status: "ready", description: "Your installed claude" },
          { id: "codex", name: "Codex", command: "codex-acp", args: [], source: "known", status: "installable", installHint: "npm i -g codex" },
        ],
        saveKey: (p, key) => {
          savedKeys.push(`${p}=${key}`);
          provider.saved = true;
          return "/keys/auth.json";
        },
      },
    });
    void app.run();
    app.submit("/model");
    await settle(terminal);
    let lines = plain(terminal.lines());
    let text = lines.join("\n");
    expect(text).toContain("Models · 1 provider ready · 1 agent · 1 more need a key");
    expect(text).toMatch(/test\s+1 model · ready · current/);
    expect(text).toMatch(/agent\/claude\s+agent · Claude Agent/);
    expect(text).toMatch(/openai\s+1 model · needs an API key/);
    expect(text).toMatch(/agent\/codex\s+agent · not installed · enter to install/);
    // The picker sits at the bottom, where the input box was, above the status line.
    const title = lines.findIndex((l) => l.includes("Models ·"));
    expect(title).toBeGreaterThan(lines.length / 2);
    expect(lines.slice(title).some((l) => l.includes("esc close"))).toBe(true);

    // A provider without a key asks for one; what is typed never shows.
    terminal.input("open");
    await settle(terminal);
    terminal.input("\r");
    await settle(terminal);
    text = screenText(terminal);
    expect(text).toContain("API key for openai");
    terminal.input("sk-secret-1234");
    await settle(terminal);
    text = plain(terminal.lines()).join("\n");
    expect(text).not.toContain("sk-secret");
    expect(text).toContain("••••");
    terminal.input("\r");
    await settle(terminal);
    expect(savedKeys).toEqual(["openai=sk-secret-1234"]);
    text = plain(terminal.lines()).join("\n");
    expect(text).toContain("Saved the openai key (…1234) to /keys/auth.json.");
    // Then its models are listed; esc goes back to the providers.
    expect(text).toMatch(/gpt-x\s+GPT X · 200k ctx/);
    terminal.input("\x1b");
    await settle(terminal);
    expect(screenText(terminal)).toContain("Models · 2 providers ready");
    terminal.input("\x1b");
    await settle(terminal);
    expect(screenText(terminal)).not.toContain("Models ·");
    app.stop();
  });

  it("/model opens an agent's own models after the agent", async () => {
    const asked: string[] = [];
    const { app, terminal } = setupScripted({
      app: {
        agents: () => [{ id: "claude", name: "Claude Agent", command: "claude", args: [], source: "known", status: "ready", protocol: "claude-code" }],
        agentModels: async (id) => {
          asked.push(id);
          return [
            { id: "opus", name: "Opus", description: "strong all-rounder" },
            { id: "haiku", name: "Haiku" },
          ];
        },
      },
    });
    void app.run();
    app.submit("/model");
    await settle(terminal);
    terminal.input("agent/claude");
    await settle(terminal);
    terminal.input("\r");
    await settle(terminal);
    const text = plain(terminal.lines()).join("\n");
    expect(asked).toEqual(["claude"]);
    expect(text).toContain("Claude Agent · pick its model · 2 models");
    expect(text).toMatch(/default\s+whatever Claude Agent is set to use/);
    expect(text).toMatch(/opus\s+Opus — strong all-rounder/);
    app.stop();
  });

  it("/agents installs an agent, signs it in, then offers to use it", async () => {
    let installed = false;
    const ran: string[][] = [];
    const agents = () => [
      { id: "copilot", name: "GitHub Copilot", command: "copilot", args: ["--acp"], source: "known" as const, status: installed ? ("ready" as const) : ("installable" as const) },
    ];
    const { app, terminal } = setupScripted({
      app: {
        agents,
        refreshAgents: () => {},
        installPlan: (packages) => ({ command: ["npm", "install", "-g", ...packages], notes: [] }),
        runCommand: async (command) => {
          ran.push(command);
          if (command[0] === "npm") installed = true;
          return 0;
        },
      },
    });
    void app.run();
    app.submit("/agents");
    await settle(terminal);
    let text = plain(terminal.lines()).join("\n");
    expect(text).toContain("Agents · 0 ready · 1 not installed");
    expect(text).toMatch(/GitHub Copilot\s+agent\/copilot · not installed · enter to install/);
    terminal.input("\r");
    await settle(terminal);
    text = plain(terminal.lines()).join("\n");
    expect(text).toMatch(/Install, then sign in\s+Sign in to GitHub/);
    expect(text).toMatch(/Install only\s+runs: npm install -g @github\/copilot/);
    // Install, then sign in, in one go: the first choice.
    terminal.input("\r");
    await settle(terminal);
    await settle(terminal);
    expect(ran).toEqual([
      ["npm", "install", "-g", "@github/copilot"],
      ["copilot", "login"],
    ]);
    text = plain(terminal.lines()).join("\n");
    expect(text).toContain("GitHub Copilot is installed.");
    expect(text).toContain('GitHub Copilot is set up. Choose "Use it" to make it the model.');
    expect(text).toMatch(/Use it\s+make agent\/copilot the model/);
    app.stop();
  });

  it("/memory lists what Fry remembers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-tui-mem-"));
    const memory = new MemoryStore({ configDir: join(dir, "c"), dataDir: join(dir, "d"), cwd: dir });
    memory.add("user", "Prefers short answers");
    const { app, terminal } = setupScripted({ app: { memory } });
    void app.run();
    app.submit("/memory");
    await settle(terminal);
    const text = screenText(terminal);
    expect(text).toContain("About you (USER.md)");
    expect(text).toContain("• Prefers short answers");
    expect(text).toContain("/memory edit user|memory|project|soul");
    app.stop();
  });

  it("/gateway approves a pairing code with enter", async () => {
    const approved: string[] = [];
    const { app, terminal } = setupScripted({
      app: {
        gateway: {
          status: () => ({ running: true, detail: "running as @fry_bot" }),
          pending: () => (approved.length ? [] : [{ code: "K7QM-2XPA", name: "Asha", platform: "telegram", minutesLeft: 42 }]),
          allowed: () => [],
          approve: (code) => {
            approved.push(code);
            return "Approved Asha on telegram as the owner. They can talk to Fry now.";
          },
          hasToken: () => true,
          connect: async () => "fry_bot",
        },
      },
    });
    void app.run();
    app.submit("/gateway");
    await settle(terminal);
    let text = screenText(terminal);
    expect(text).toContain("Gateway · running as @fry_bot");
    expect(text).toMatch(/Approve Asha\s+telegram · code K7QM-2XPA · 42 min left/);
    terminal.input("\r");
    await settle(terminal);
    text = screenText(terminal);
    expect(approved).toEqual(["K7QM-2XPA"]);
    expect(text).toContain("Approved Asha on telegram as the owner.");
    app.stop();
  });

  it("/remote starts remote control, shows the link and viewers, and stops", async () => {
    const calls: string[] = [];
    let on = false;
    let viewers = 0;
    const { app, terminal } = setupScripted({
      app: {
        remote: {
          start: async (opts) => {
            calls.push(`start ${opts.host ?? "default"}`);
            on = true;
            return { url: "http://192.168.1.9:4000/#k=secret", host: opts.host ?? "127.0.0.1" };
          },
          stop: async () => {
            calls.push("stop");
            on = false;
          },
          running: () => on,
          viewers: () => viewers,
          switched: (from) => void calls.push(`switched from ${from}`),
          url: () => (on ? "http://192.168.1.9:4000/#k=secret" : undefined),
        },
      },
    });
    void app.run();
    app.submit("/remote --host 0.0.0.0");
    await settle(terminal);
    let text = plain(terminal.lines()).join("\n");
    expect(calls).toEqual(["start 0.0.0.0"]);
    expect(text).toContain("http://192.168.1.9:4000/#k=secret");
    expect(text).toContain("Listening on the network");
    // The QR code is drawn with half blocks.
    expect(text).toContain("▀▀▀▀▀▀▀");
    expect(text).toContain("remote: 0 viewers");
    viewers = 1;
    await new Promise((r) => setTimeout(r, 1100));
    await settle(terminal);
    expect(plain(terminal.lines()).join("\n")).toContain("remote: 1 viewer");
    app.submit("/new");
    await settle(terminal);
    expect(calls.some((c) => c.startsWith("switched from ses_"))).toBe(true);
    app.submit("/remote off");
    await settle(terminal);
    text = plain(terminal.lines()).join("\n");
    expect(calls.at(-1)).toBe("stop");
    expect(text).toContain("Remote control is off.");
    expect(text).not.toContain("remote: 1 viewer");
    app.stop();
  });

  it("ctrl+c closes a picker, then quits as usual", async () => {
    const { app, terminal } = setupScripted({ app: { agents: () => [{ id: "claude", name: "Claude Agent", command: "claude", args: [], source: "known", status: "ready" }] } });
    const done = app.run();
    app.submit("/agents");
    await settle(terminal);
    expect(screenText(terminal)).toContain("Agents · 1 ready");
    terminal.input("\x03");
    await settle(terminal);
    expect(screenText(terminal)).not.toContain("Agents · 1 ready");
    terminal.input("\x03");
    terminal.input("\x03");
    await done;
  });

  it("/model sends GitHub Copilot to the Copilot agent instead of asking for a key", async () => {
    class WithCopilot extends ScriptedProvider {
      override listModels(): ModelInfo[] {
        return [SCRIPTED, { provider: "github-copilot", id: "gpt-x", name: "GPT X", contextWindow: 100_000, maxOutput: 8_000, reasoning: false }];
      }
      override async isConfigured(model?: ModelInfo): Promise<boolean> {
        return model?.provider !== "github-copilot";
      }
    }
    const { app, terminal } = setupScripted({
      provider: new WithCopilot(),
      app: {
        agents: () => [{ id: "copilot", name: "GitHub Copilot", command: "copilot", args: ["--acp"], source: "known", status: "installable" }],
        saveKey: () => "x",
        installPlan: (packages) => ({ command: ["npm", "install", "-g", ...packages], notes: [] }),
      },
    });
    void app.run();
    app.submit("/model");
    await settle(terminal);
    let text = plain(terminal.lines()).join("\n");
    expect(text).toMatch(/github-copilot\s+1 model · signs in through agent\/copilot · enter to set up/);
    terminal.input("github-copilot");
    await settle(terminal);
    terminal.input("\r");
    await settle(terminal);
    text = plain(terminal.lines()).join("\n");
    expect(text).toContain("Copilot signs in through GitHub, not with a key.");
    expect(text).toContain("GitHub Copilot · not installed");
    expect(text).not.toContain("API key for github-copilot");
    app.stop();
  });

  it("/model offers to install an agent that is missing", async () => {
    const { app, terminal } = setupScripted({
      app: {
        agents: () => [{ id: "codex", name: "Codex", command: "codex-acp", args: [], source: "known", status: "installable", installHint: "npm i -g codex" }],
        installPlan: (packages) => ({ command: ["npm", "install", "-g", ...packages], notes: [] }),
      },
    });
    void app.run();
    app.submit("/model");
    await settle(terminal);
    terminal.input("codex");
    await settle(terminal);
    terminal.input("\r");
    await settle(terminal);
    const text = plain(terminal.lines()).join("\n");
    expect(text).toContain("Codex · not installed");
    expect(text).toMatch(/Install, then sign in\s+Sign in to your ChatGPT or OpenAI account/);
    expect(text).toMatch(/Install only\s+runs: npm install -g @openai\/codex/);
    app.stop();
  });


  it("draws a logged notice once", async () => {
    const { app, session, provider, terminal } = setupScripted();
    const call = { name: "read", args: { path: "src/a.ts" } };
    provider.queue(...Array.from({ length: 7 }, () => ({ calls: [call] })), { text: "ok" });
    void app.run();
    const done = idle(session);
    app.submit("loop");
    await done;
    await settle(terminal);
    const text = screenText(terminal);
    expect(text.split("repeated six times").length - 1).toBe(1);
    app.stop();
  });

  it("denies with feedback typed into the approval panel", async () => {
    const { app, session, provider, terminal } = setupScripted();
    provider.queue({ calls: [{ name: "edit", args: { path: "a.ts", old_string: "x", new_string: "y" } }] }, { text: "OK, I will use a regex." });
    void app.run();
    const asked = next(session, "permission.requested");
    const done = idle(session);
    app.submit("change it");
    await asked;
    await settle(terminal);
    terminal.input("3");
    terminal.input("\r");
    await settle(terminal);
    expect(terminal.visible().join("\n")).toContain("↳ what should Fry do instead?");
    for (const ch of "use a regex") terminal.input(ch);
    terminal.input("\r");
    await done;
    await settle(terminal);
    const result = session.events().find((e): e is Extract<LoggedEvent, { type: "tool.result" }> => e.type === "tool.result");
    expect(result?.isError).toBe(true);
    expect(result?.content).toContain('said: "use a regex"');
    expect(session.events().find((e) => e.type === "permission.decided")).toMatchObject({ decision: "deny", by: "user", feedback: "use a regex" });
    const screen = screenText(terminal);
    expect(screen).toMatch(/✗ edit {2}a\.ts/);
    expect(screen).toContain('│ The user declined this call and said: "use a regex"');
    expect(screen).toContain("OK, I will use a regex.");
    app.stop();
  });

  it("denies on esc instead of interrupting the turn, and can allow for the session", async () => {
    const { app, session, provider, terminal } = setupScripted();
    provider.queue(
      { calls: [{ name: "edit", args: { path: "a.ts", old_string: "x", new_string: "y" } }] },
      { calls: [{ name: "edit", args: { path: "b.ts", old_string: "x", new_string: "y" } }] },
      { text: "Done." },
    );
    void app.run();
    const done = idle(session);
    let asks = 0;
    session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      asks++;
      // First: esc denies. Second: down, enter allows for the session.
      setTimeout(() => {
        if (asks === 1) terminal.input("\x1b");
        else {
          terminal.input("\x1b[B");
          terminal.input("\r");
        }
      }, 20);
    });
    app.submit("edit both");
    await done;
    const last = session.events().filter((e) => e.type === "assistant.message").at(-1);
    expect(last?.type === "assistant.message" && last.stopReason).toBe("stop");
    const results = session.events().filter((e) => e.type === "tool.result");
    expect(results.map((r) => r.type === "tool.result" && r.isError)).toEqual([true, false]);
    expect(session.allowedThisSession).toContain("edit(b.ts)");
    app.stop();
  });

  it("cycles the permission mode with shift+tab, in the status line and the transcript", async () => {
    const { app, session, terminal, log, theme } = setupScripted();
    void app.run();
    await settle(terminal);
    expect(terminal.visible().join("\n")).toContain("» ask");
    terminal.input("\x1b[Z");
    expect(session.mode).toBe("auto-edit");
    terminal.input("\x1b[Z");
    expect(session.mode).toBe("auto");
    terminal.input("\x1b[Z");
    expect(session.mode).toBe("full");
    await settle(terminal);
    const screen = screenText(terminal);
    expect(screen).toContain("◆ Scripted · test  » full");
    // Consecutive changes share one line.
    const modeLines = plain(app.transcriptLines(100)).filter((l) => l.includes(" mode · "));
    expect(modeLines).toEqual(["» full mode · runs everything without asking"]);
    expect(renderTranscript(theme, log.events(session.id), 100, { showThinking: () => false })).toEqual(app.transcriptLines(100));

    app.submit("/mode plan");
    app.submit("/mode nonsense");
    await settle(terminal);
    expect(session.mode).toBe("plan");
    expect(screenText(terminal)).toContain("Mode must be one of: ask, auto-edit, auto, full, plan, unrestricted.");
    app.stop();
  });

  it("places a mode change made while a reply streams where a replay puts it", async () => {
    const gate = new Gate();
    const { app, session, provider, terminal, log, theme } = setupScripted();
    provider.queue({ calls: [{ name: "read", args: { path: "a.ts" } }] }, { text: "Still thinking", calls: [{ name: "read", args: { path: "b.ts" } }], hold: gate.opened }, { text: "Done." });
    void app.run();
    const done = idle(session);
    const streaming = new Promise<void>((resolve) => {
      const off = session.subscribe((e) => {
        if (e.type === "tool.started" && e.call.args.path === "b.ts") {
          off();
          resolve();
        }
      });
    });
    app.submit("go");
    await streaming;
    terminal.input("\x1b[Z");
    gate.open();
    await done;
    const live = app.transcriptLines(100);
    expect(renderTranscript(theme, log.events(session.id), 100, { showThinking: () => false })).toEqual(live);
    const lines = plain(live);
    const mode = lines.findIndex((l) => l.startsWith("» auto-edit mode"));
    expect(mode).toBeGreaterThan(lines.findIndex((l) => l.includes("read  a.ts")));
    expect(mode).toBeLessThan(lines.findIndex((l) => l.includes("Still thinking")));
    app.stop();
  });

  it("never redraws the whole screen for spinners that scrolled off it", async () => {
    const gate = new Gate();
    const { app, session, provider, terminal } = setupScripted({ gate, rows: 20 });
    const calls = Array.from({ length: 30 }, (_, i) => ({ name: "read", args: { path: `slow${i}.ts` } }));
    provider.queue({ calls }, { text: "Read them all." });
    void app.run();
    const done = idle(session);
    const started = new Promise<void>((resolve) => {
      let n = 0;
      const off = session.subscribe((e) => {
        if (e.type === "tool.started" && ++n === 30) {
          off();
          resolve();
        }
      });
    });
    app.submit("read everything");
    await started;
    await settle(terminal);
    const before = app.fullRedraws;
    const frames = terminal.writes.length;
    await new Promise((r) => setTimeout(r, 400));
    expect(terminal.writes.length).toBeGreaterThan(frames); // the visible spinners still move
    expect(app.fullRedraws).toBe(before);
    gate.open();
    await done;
    app.stop();
  });

  it("gives a turn interrupted during its tools a summary line, live and in replay", async () => {
    const { app, session, provider, terminal, log, theme } = setupScripted();
    provider.queue({ text: "Running it.", calls: [{ name: "bash", args: { command: "make deploy" } }] });
    void app.run();
    const done = idle(session);
    const off = session.subscribe((e) => {
      if (e.type === "permission.requested") session.abort();
    });
    app.submit("deploy it");
    await done;
    off();
    await settle(terminal);
    const live = app.transcriptLines(100);
    expect(renderTranscript(theme, log.events(session.id), 100, { showThinking: () => false })).toEqual(live);
    const footer = plain(live).find((l) => l.includes("scripted ·"));
    expect(footer).toMatch(/1 tool call .* · interrupted$/);
    app.stop();
  });

  it("runs custom commands and skills: the transcript shows what was typed, the model gets the expansion", async () => {
    const commands: CommandInfo[] = [
      { name: "fix-issue", description: "Fix an issue", body: "Fix issue #$ARGUMENTS and read @notes.txt.", source: { scope: "project", origin: "claude", file: "/x/fix-issue.md" } },
    ];
    const skills: SkillInfo[] = [{ name: "greet", description: "Greets people", dir: "/s/greet", source: { scope: "user", origin: "fry", file: "/s/greet/SKILL.md" } }];
    const { app, session, provider, terminal, log, theme, dir } = setupScripted({ commands, skills });
    writeFileSync(join(dir, "notes.txt"), "remember\n");
    provider.queue({ text: "On it." }, { text: "Ahoy." });
    void app.run();
    let done = idle(session);
    app.submit("/fix-issue 42");
    await done;
    done = idle(session);
    app.submit("/greet Sam");
    await done;
    await settle(terminal);
    const messages = session.events().flatMap((e) => (e.type === "user.message" ? [e.text] : []));
    expect(messages[0]).toBe('/fix-issue 42\n\n<command-expansion name="fix-issue">\nFix issue #42 and read @notes.txt.\n</command-expansion>\n\n<file path="notes.txt">\nremember\n</file>');
    expect(messages[1]).toBe('/greet Sam\n\n<command-expansion name="greet">\nUse the greet skill.\n\nSam\n</command-expansion>');
    const screen = screenText(terminal);
    expect(screen).toContain("› /fix-issue 42");
    expect(screen).toContain("⎿ notes.txt · 1 line");
    expect(screen).not.toContain("command-expansion");
    expect(renderTranscript(theme, log.events(session.id), 100, { showThinking: () => false })).toEqual(app.transcriptLines(100));
    app.submit("/nope");
    await settle(terminal);
    expect(screenText(terminal)).toContain("Unknown command /nope");
    app.stop();
  });

  it("runs a workflow with a live step list, asks at its gate, and adds the result to the conversation", async () => {
    let host: WorkflowHost | undefined;
    const yaml = [
      "name: demo",
      "inputs:",
      "  topic: { type: string }",
      "steps:",
      "  - id: plan",
      "    agent: general",
      "    prompt: Plan {{ inputs.topic }}",
      "  - id: ok",
      "    gate: { approval: Ship the plan? }",
      "  - id: check",
      "    run: { tool: read, args: { path: src/a.ts } }",
    ].join("\n");
    const launcher: WorkflowLauncher = {
      list: () => [{ name: "demo", description: "A demo", kind: "yaml" }],
      start: async (target, inputs) => {
        if (target !== "demo") throw new Error(`No workflow called "${target}".`);
        return { run: startWorkflow(parseWorkflow(yaml, "/demo.yaml"), host!, { inputs }), name: "demo" };
      },
    };
    const { app, session, provider, terminal, log, theme, dir } = setupScripted({ workflows: launcher, mode: "full" });
    host = {
      log,
      cwd: dir,
      base: { provider, version: "test", instructions: false, spillRoot: join(dir, ".spill"), snapshot: () => ({ cwd: dir }) },
      defaultModel: SCRIPTED,
      resolveModel: () => SCRIPTED,
      tools: fakeTools(),
      agents: [],
      mode: "full",
    };
    provider.queue({ text: "Plan: do it." });
    void app.run();
    app.submit("/workflow");
    await settle(terminal);
    expect(screenText(terminal)).toContain("demo");

    const asked = new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (terminal.visible().join("\n").includes("Ship the plan?")) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });
    app.submit("/workflow demo topic=cats");
    await asked;
    await settle(terminal);
    let visible = terminal.visible().join("\n");
    expect(visible).toContain("Workflow demo");
    expect(visible).toMatch(/✓ plan/);
    expect(provider.requests.at(-1)?.messages.at(-1)).toMatchObject({ role: "user" });

    const result = next(session, "workflow.result");
    terminal.input("\r");
    const logged = await result;
    await settle(terminal);
    expect(logged).toMatchObject({ name: "demo", status: "done" });
    visible = terminal.visible().join("\n");
    expect(visible).toContain("Workflow demo finished");
    expect(visible).not.toContain("esc to stop");
    // The /workflow listing is a UI notice and is not logged; the result is, so a replay shows it.
    const replayed = plain(renderTranscript(theme, log.events(session.id), 100, { showThinking: () => false }));
    expect(replayed.some((l) => l.includes("Workflow demo finished"))).toBe(true);

    // The model sees the result with the next message.
    provider.queue({ text: "Seen." });
    const done = idle(session);
    app.submit("what happened?");
    await done;
    const sent = JSON.stringify(provider.requests.at(-1)?.messages.at(-1));
    expect(sent).toContain("workflow-result name=\\\"demo\\\"");
    app.submit("/workflow nope");
    await settle(terminal);
    expect(screenText(terminal)).toContain('No workflow called "nope"');
    app.stop();
  });

  it("runs !commands without the model", async () => {
    const { app, session, provider, terminal } = setupScripted();
    void app.run();
    const shell = next(session, "user.shell");
    app.submit("!false && echo hi");
    await shell;
    await settle(terminal);
    const screen = screenText(terminal);
    expect(screen).toContain("! false && echo hi");
    expect(screen).toContain("│ ran false && echo hi");
    expect(screen).toContain("│ exit code 1");
    expect(screen).not.toContain("[exit code 1]");
    expect(provider.requests).toHaveLength(0);
    expect(session.events().some((e) => e.type === "user.message")).toBe(false);
    app.stop();
  });

  it("attaches @files to the message but shows it as typed", async () => {
    const { app, session, provider, terminal, dir } = setupScripted();
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "notes.txt"), "alpha\nbeta\n");
    writeFileSync(join(dir, "blob.bin"), Buffer.from([1, 2, 0, 3]));
    writeFileSync(join(dir, "..", "outside.txt"), "secret");
    provider.queue({ text: "Read them." });
    void app.run();
    const done = idle(session);
    app.submit("summarize @src/notes.txt, @blob.bin, @../outside.txt and @missing.md");
    await done;
    await settle(terminal);
    const message = session.events().find((e) => e.type === "user.message");
    const text = message?.type === "user.message" ? message.text : "";
    expect(text).toBe('summarize @src/notes.txt, @blob.bin, @../outside.txt and @missing.md\n\n<file path="src/notes.txt">\nalpha\nbeta\n</file>');
    expect(splitAttachments(text)).toEqual({ text: "summarize @src/notes.txt, @blob.bin, @../outside.txt and @missing.md", files: [{ path: "src/notes.txt", lines: 2 }] });
    const screen = screenText(terminal);
    expect(screen).toContain("› summarize @src/notes.txt, @blob.bin, @../outside.txt and @missing.md");
    expect(screen).toContain("⎿ src/notes.txt · 2 lines");
    expect(screen).not.toContain("alpha");
    app.stop();
  });

  it("pins the task list above the editor and folds it when everything is done", async () => {
    const { app, session, provider, terminal } = setupScripted();
    const todo = (statuses: TodoItem["status"][]) => ({
      name: "todo",
      args: { todos: statuses.map((status, i) => ({ content: `Task ${i + 1}`, status })) },
    });
    provider.queue({ calls: [todo(["completed", "in_progress", "pending"])] }, { text: "Working on it." });
    void app.run();
    let done = idle(session);
    app.submit("do three things");
    await done;
    await settle(terminal);
    let visible = plain(terminal.visible());
    const editorTop = visible.findIndex((l) => /^─+$/.test(l));
    expect(visible.slice(editorTop - 4, editorTop)).toEqual([" Tasks 1/3", "   ✓ Task 1", "   ▸ Task 2", "   ○ Task 3"]);

    provider.queue({ calls: [todo(["completed", "completed", "completed"])] }, { text: "All three done." });
    done = idle(session);
    app.submit("finish");
    await done;
    await settle(terminal);
    visible = plain(terminal.visible());
    expect(visible).toContain(" ✓ 3 tasks done");
    expect(visible).not.toContain(" Tasks 3/3");

    app.submit("/todos");
    await settle(terminal);
    expect(screenText(terminal)).toContain("Tasks · 3 of 3 done");
    app.stop();
  });
});

describe("TranscriptBuilder", () => {
  it("advances only the spinners within the visible rows", () => {
    const container = new Container();
    const builder = new TranscriptBuilder(new Theme(PALETTE, "truecolor"), container, { showThinking: () => false });
    builder.assistantStarted();
    const cards = Array.from({ length: 6 }, (_, i) => builder.toolStarted({ type: "toolCall", id: `c${i}`, name: "read", args: { path: `f${i}` } }));
    const frame = (card: ToolCardView) => stripTerminalSequences(card.render(80)[card.spaced ? 1 : 0]!).trim()[0];
    builder.tick({ width: 80, rows: 2 });
    expect(cards.map(frame)).toEqual(["⠋", "⠋", "⠋", "⠋", "⠙", "⠙"]);
    builder.tick();
    expect(cards.map(frame)).toEqual(["⠙", "⠙", "⠙", "⠙", "⠹", "⠹"]);
  });
});

describe("turnSummary", () => {
  it("sums every reply since the last user message", () => {
    const base = { sessionId: "s", model: "test/scripted", parts: [] as Part[], durationMs: 5 };
    const usage = { input: 10, output: 5, cacheRead: 30, cacheWrite: 0, cost: 0.01 };
    const events = [
      { ...base, seq: 1, ts: 1000, type: "user.message", text: "hi" },
      { ...base, seq: 2, ts: 1500, type: "assistant.message", usage, stopReason: "toolUse", parts: [{ type: "toolCall", id: "a", name: "read", args: {} }] },
      { ...base, seq: 3, ts: 1600, type: "tool.result", callId: "a", name: "read", content: "", isError: false },
      { ...base, seq: 4, ts: 4000, type: "assistant.message", usage, stopReason: "stop", parts: [{ type: "text", text: "ok" }] },
    ] as unknown as LoggedEvent[];
    expect(turnSummary(events, 3)).toEqual({
      model: "test/scripted",
      usage: { input: 20, output: 10, cacheRead: 60, cacheWrite: 0, cost: 0.02 },
      durationMs: 3000,
      steps: 2,
      toolCalls: 1,
    });
    expect(turnSummary(events, 2)).toBeUndefined();
  });
});
