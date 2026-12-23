import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeJob, EventLog, JobStore, type ModelInfo, type ModelProvider, type Part, Session, type SessionOptions, type StreamEvent, type StreamRequest, builtinTools } from "@fry/core";
import { afterEach, describe, expect, it } from "vitest";
import { FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import { AccessStore, normaliseCode } from "../src/gateway/access.js";
import { Gateway } from "../src/gateway/core.js";
import { Scheduler } from "../src/gateway/scheduler.js";
import { TelegramAdapter } from "../src/gateway/telegram.js";
import { MAX_BODY, sign, WebhookServer } from "../src/gateway/webhooks.js";
import { offerToPhone, settle, takeOver, watchWanted } from "../src/handover.js";
import { liveControl } from "../src/live-command.js";
import { topLevel, type WorkerHost } from "../src/worker.js";
import { type FakeTelegram, startFakeTelegram } from "./fixtures/fake-telegram.js";

const MODEL: ModelInfo = { provider: "test", id: "scripted", name: "Scripted", contextWindow: 100_000, maxOutput: 8_000, reasoning: false };

interface Script {
  text?: string;
  calls?: { name: string; args: Record<string, unknown> }[];
  delayMs?: number;
}

class Scripted implements ModelProvider {
  readonly requests: StreamRequest[] = [];
  private scripts: Script[] = [];
  private seq = 0;
  /** Answers by request content, when no script is queued. */
  responder?: (request: StreamRequest) => Script;
  queue(...s: Script[]): this {
    this.scripts.push(...s);
    return this;
  }
  listModels(): ModelInfo[] {
    return [MODEL];
  }
  resolveModel(ref: string): ModelInfo | undefined {
    return ref === "test/scripted" || ref === "scripted" ? MODEL : undefined;
  }
  async isConfigured(): Promise<boolean> {
    return true;
  }
  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    this.requests.push(structuredClone({ ...request, signal: undefined }));
    const script = this.scripts.shift() ?? this.responder?.(request) ?? { text: "(no script)" };
    const parts: Part[] = [];
    const usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.001 };
    if (script.delayMs) await new Promise((r) => setTimeout(r, script.delayMs));
    if (script.text) {
      parts.push({ type: "text", text: script.text });
      yield { type: "text", delta: script.text };
    }
    for (const call of script.calls ?? []) {
      const part = { type: "toolCall" as const, id: `call_${++this.seq}`, name: call.name, args: call.args };
      parts.push(part);
      yield { type: "toolcall.start", id: part.id, name: part.name };
      yield { type: "toolcall", call: part };
    }
    yield { type: "done", result: { parts, usage, stopReason: (script.calls?.length ?? 0) > 0 ? "toolUse" : "stop" } };
  }
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(opts: { approvalTimeoutMs?: number; live?: ConstructorParameters<typeof Gateway>[0]["live"]; routine?: ConstructorParameters<typeof Gateway>[0]["routine"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fry-gw-"));
  const cwd = join(dir, "work");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(cwd);
  const provider = new Scripted();
  const log = new EventLog(":memory:");
  const opened: { req: Parameters<WorkerHost["open"]>[0]; session: Session }[] = [];
  const host: WorkerHost = {
    version: "test",
    defaultCwd: cwd,
    async open(req) {
      const options: SessionOptions = {
        log,
        provider,
        model: MODEL,
        cwd: req.cwd,
        version: "test",
        snapshot: () => ({ cwd: req.cwd }),
        instructions: false,
        jobPollMs: 0,
        spillRoot: join(dir, "spill"),
        ...(req.mode ? { mode: req.mode } : {}),
        ...(req.systemPromptAppend ? { systemPromptAppend: req.systemPromptAppend } : {}),
        ...(req.services ? { services: req.services } : {}),
        ...(req.budget ? { budget: req.budget } : {}),
        ...(req.questions ? { questions: "normal" } : {}),
        tools: builtinTools({ schedule: req.services?.jobs !== undefined }),
      };
      const session = req.resumeId ? Session.resume(req.resumeId, options) : Session.create(options);
      opened.push({ req, session });
      const { model: _model, ...base } = options;
      return {
        session,
        cwd: req.cwd,
        extensions: { commands: [], skills: [], report: () => "" },
        workflow: { base, cwd: req.cwd, configDir: dir, trusted: true, agents: [] },
        dispose: async () => session.close(),
      };
    },
    findSession: (id) => log.findSession(id),
    listSessions: (d, limit = 20) => topLevel(log, d, limit),
  };
  const tg = await startFakeTelegram();
  cleanups.push(() => tg.close());
  const access = new AccessStore(dir);
  const jobs = new JobStore(dir);
  const adapter = new TelegramAdapter({ token: tg.token, apiBase: tg.apiBase, pollTimeoutSec: 1 });
  const lines: string[] = [];
  const gateway = new Gateway({
    adapters: [adapter],
    access,
    host,
    jobs,
    dataDir: dir,
    config: { cwd },
    log: (l) => void lines.push(l),
    editGapMs: 5,
    typingEveryMs: 1000,
    ...(opts.approvalTimeoutMs ? { approvalTimeoutMs: opts.approvalTimeoutMs } : {}),
    ...(opts.live ? { live: opts.live } : {}),
    ...(opts.routine ? { routine: opts.routine } : {}),
  });
  await gateway.start();
  cleanups.push(() => gateway.stop());
  return { dir, cwd, provider, log, host, opened, tg, access, jobs, gateway, lines };
}

/** Pair user 1001 as the owner. */
async function pair(tg: FakeTelegram, access: AccessStore) {
  tg.userSays("hello");
  await tg.waitFor(() => tg.sent.some((m) => m.text.includes("pairing code")));
  const code = /pairing code is ([A-Z0-9-]{9})/.exec(tg.sent.at(-1)!.text)![1]!;
  access.approve(code);
  return code;
}

const texts = (tg: FakeTelegram) => tg.sent.map((m) => m.text);

describe("hand over (Phase 16)", () => {
  it("takes a session from the terminal while it works, goes on with it, and gives it back", async () => {
    const { tg, gateway, access, provider, log, cwd, dir, opened } = await setup();
    await pair(tg, access);
    // One process plays both places: the terminal's lease looks like that of another one while it is open.
    const away = new Set<string>();
    const leases = { leaseHolder: (id: string) => (away.has(id) ? { holder: "t", pid: 1, host: "h", heartbeatAt: Date.now() } : undefined) };
    cleanups.push(gateway.watchHandover(leases));
    const terminal = Session.create({ log, provider, model: MODEL, cwd, version: "test", instructions: false });
    away.add(terminal.id);
    cleanups.push(
      watchWanted(dir, () => (away.has(terminal.id) ? [terminal] : []), async (s) => {
        await settle(s);
        s.close();
        away.delete(s.id);
      }),
    );
    provider.queue({ text: "slow", delayMs: 3000 }, { text: "Finished on the phone." });
    void terminal.prompt("build it");
    await new Promise((r) => setTimeout(r, 50));
    offerToPhone(dir, terminal.id);
    await tg.waitFor(() => texts(tg).some((x) => x.includes("It was at work, and goes on.")), 6000);
    await tg.waitFor(() => texts(tg).some((x) => x.includes("Finished on the phone.")), 6000);
    expect(opened.at(-1)!.req).toMatchObject({ resumeId: terminal.id, cwd, mode: "ask" });

    // And back: whoever has it now is told, and the chat begins anew.
    const chat = opened.at(-1)!.session;
    away.add(chat.id);
    const back = takeOver({ leaseHolder: (id) => (texts(tg).some((x) => x.includes("It goes on in the terminal")) ? undefined : leases.leaseHolder(id)) }, dir, chat.id, "terminal");
    await expect(back).resolves.toBe(false);
    await tg.waitFor(() => texts(tg).some((x) => x.includes("It goes on in the terminal now.")));
    away.clear();
    provider.queue({ text: "A new one." });
    tg.userSays("hello again");
    await tg.waitFor(() => texts(tg).some((x) => x.includes("A new one.")));
    expect(opened.at(-1)!.session.id).not.toBe(terminal.id);
  }, 20_000);
});

describe("gateway access", () => {
  it("gives a stranger a pairing code and nothing else, then talks once approved", async () => {
    const { tg, access, provider, opened } = await setup();
    tg.userSays("hi, who are you?", { id: 1001, firstName: "Asha" });
    await tg.waitFor(() => tg.sent.length === 1);
    expect(tg.sent[0]!.text).toMatch(/Fry doesn't know you yet\. Your pairing code is [A-Z2-9]{4}-[A-Z2-9]{4}/);
    // Asking again within ten minutes: the same code, no new message.
    tg.userSays("hello??", { id: 1001, firstName: "Asha" });
    await new Promise((r) => setTimeout(r, 150));
    expect(tg.sent).toHaveLength(1);
    expect(opened).toHaveLength(0);
    expect(provider.requests).toHaveLength(0);
    const pending = access.pending();
    expect(pending).toHaveLength(1);
    const user = access.approve(normaliseCode(pending[0]!.code).toLowerCase());
    expect(user).toMatchObject({ name: "Asha", owner: true });
    provider.queue({ text: "I'm Fry." });
    tg.userSays("now?", { id: 1001, firstName: "Asha" });
    await tg.waitFor(() => texts(tg).includes("I'm Fry."));
    expect(opened[0]!.req.mode).toBe("ask");
    expect(provider.requests[0]!.system).toContain("through Telegram, on their phone");
  });

  it("ignores group chats", async () => {
    const { tg, access, provider } = await setup();
    await pair(tg, access);
    const before = tg.sent.length;
    tg.userSays("hey bot", { id: 1001, chatId: -5000, chatType: "group" });
    await new Promise((r) => setTimeout(r, 150));
    expect(tg.sent).toHaveLength(before);
    expect(provider.requests).toHaveLength(0);
  });
});

describe("gateway chat", () => {
  it("edits progress in place, ends it as a summary, and sends the reply", async () => {
    const { tg, access, provider, cwd } = await setup();
    await pair(tg, access);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(cwd, "notes.txt"), "buy milk\n");
    provider.queue({ text: "Reading.", calls: [{ name: "read", args: { path: "notes.txt" } }], delayMs: 20 }, { text: "Your note says: buy milk.", delayMs: 300 });
    tg.userSays("what's in my notes?");
    await tg.waitFor(() => texts(tg).includes("Your note says: buy milk."));
    const progress = tg.sent.find((m) => m.text.startsWith("✓ Done"));
    expect(progress?.text).toMatch(/^✓ Done · 1 tool · \d+s · \$0\.00\d+$/);
    // The tool line reaches the chat either in the first progress message or in an edit of it.
    expect([...tg.sent, ...tg.edits].some((e) => e.text.includes("read notes.txt"))).toBe(true);
    expect(tg.actions).toContain("typing");
  });

  it("says under the reply what was checked, and shows the receipt", async () => {
    const { tg, access, provider } = await setup();
    await pair(tg, access);
    tg.userSays("/mode full");
    await tg.waitFor(() => texts(tg).some((t) => /mode/i.test(t) && t.includes("full")));
    provider.queue({ calls: [{ name: "write", args: { path: "add.js", content: "1;\n" } }] }, { text: "Written." });
    tg.userSays("make add.js");
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Written.")));
    expect(texts(tg).find((t) => t.startsWith("Written."))).toContain("not checked: Fry found no tests here · 1 file, +1 −0");
    tg.userSays("/receipt");
    await tg.waitFor(() => texts(tg).some((t) => t.includes("A add.js  +1 −0")));
    tg.userSays("/project");
    await tg.waitFor(() => texts(tg).some((t) => t.includes("no commands for tests")));
  });

  it("asks for approval with buttons; Allow continues the turn", async () => {
    const { tg, access, provider, cwd } = await setup();
    await pair(tg, access);
    provider.queue({ calls: [{ name: "write", args: { path: "todo.txt", content: "call mum\n" } }] }, { text: "Written." });
    tg.userSays("write call mum to todo.txt");
    await tg.waitFor(() => tg.sent.some((m) => m.buttons?.length === 3));
    const card = tg.sent.find((m) => m.buttons?.length === 3)!;
    expect(card.text).toContain("🔐 Fry asks to:");
    expect(card.buttons!.map((b) => b.text)).toEqual(["Allow once", "Allow for this session", "Deny"]);
    // Someone else pressing it changes nothing.
    tg.press(card.messageId, card.buttons![0]!.data, { id: 2002, chatId: 1001 });
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(join(cwd, "todo.txt"))).toBe(false);
    tg.press(card.messageId, card.buttons![0]!.data, { id: 1001, firstName: "Asha" });
    await tg.waitFor(() => texts(tg).includes("Written."));
    expect(existsSync(join(cwd, "todo.txt"))).toBe(true);
    const settled = tg.sent.find((m) => m.messageId === card.messageId)!;
    expect(settled.text).toMatch(/^✓ Allowed once by Asha/);
    expect(settled.buttons ?? []).toHaveLength(0);
  });

  it("asks the model's questions with buttons, takes words or numbers too, and leaves it to the model in time", async () => {
    const { tg, access, provider } = await setup();
    await pair(tg, access);
    const options = [{ label: "SQLite" }, { label: "Postgres" }, { label: "MySQL" }];
    const heard = () => JSON.stringify(provider.requests.at(-1)!.messages.at(-1));
    provider.queue({ calls: [{ name: "ask_user", args: { questions: [{ question: "Which database?", options }, { question: "Which pages?", options, multiple: true }, { question: "Name?", options }] } }] }, { text: "Built." });
    tg.userSays("build it");
    const card = (q: string) => tg.sent.find((m) => m.text.includes(q) && (m.buttons?.length ?? 0) > 0);
    await tg.waitFor(() => card("Which database?") !== undefined);
    const first = card("Which database?")!;
    expect(first.buttons!.map((b) => b.text)).toEqual(["SQLite", "Postgres", "MySQL", "You decide"]);
    tg.press(first.messageId, first.buttons![0]!.data, { id: 2002, chatId: 1001 });
    await new Promise((r) => setTimeout(r, 60));
    expect(card("Which pages?")).toBeUndefined();
    tg.press(first.messageId, first.buttons![1]!.data, { id: 1001 });
    await tg.waitFor(() => card("Which pages?") !== undefined);
    tg.userSays("1, 3");
    await tg.waitFor(() => card("Name?") !== undefined);
    tg.userSays("call it Porto");
    await tg.waitFor(() => texts(tg).includes("Built."));
    expect(heard()).toContain("→ Postgres");
    expect(heard()).toContain("→ SQLite, MySQL");
    expect(heard()).toContain("call it Porto");
    expect(texts(tg)).toContain("Which database?\n→ Postgres");
  });

  it("answers /btw and /status while it works", async () => {
    const { tg, access, provider } = await setup();
    await pair(tg, access);
    provider.queue({ text: "Finished.", delayMs: 500 }, { text: "Seven." });
    tg.userSays("go");
    await tg.waitFor(() => provider.requests.length === 1);
    tg.userSays("/btw how many?");
    tg.userSays("/status");
    await tg.waitFor(() => texts(tg).includes("Seven."));
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Working.") && t.includes("Mode: ")));
    expect(texts(tg)).not.toContain("Finished.");
    await tg.waitFor(() => texts(tg).includes("Finished."));
  });

  it("says which unread messages /stop dropped", async () => {
    const { tg, access, provider } = await setup();
    await pair(tg, access);
    provider.queue({ text: "slow", delayMs: 400 });
    tg.userSays("go");
    await tg.waitFor(() => provider.requests.length === 1);
    tg.userSays("and this");
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Got it. I'll take it into account")));
    tg.userSays("/stop");
    await tg.waitFor(() => texts(tg).some((t) => t.includes("had not read this message yet") && t.includes("and this")));
  });

  it("denies when nobody answers in time, and on Deny", async () => {
    const { tg, access, provider, cwd } = await setup({ approvalTimeoutMs: 150 });
    await pair(tg, access);
    provider.queue({ calls: [{ name: "write", args: { path: "a.txt", content: "x" } }] }, { text: "Fine, I won't." });
    tg.userSays("write a.txt");
    await tg.waitFor(() => texts(tg).includes("Fine, I won't."), 3000);
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    expect(texts(tg).some((t) => t.startsWith("⌛ No answer in 0 seconds") || t.startsWith("⌛ No answer in"))).toBe(true);

    provider.queue({ calls: [{ name: "write", args: { path: "b.txt", content: "x" } }] }, { text: "Denied, ok." });
    tg.userSays("write b.txt");
    await tg.waitFor(() => tg.sent.filter((m) => m.buttons?.length === 3).length === 1);
    tg.userSays("/deny");
    await tg.waitFor(() => texts(tg).includes("Denied, ok."));
    expect(existsSync(join(cwd, "b.txt"))).toBe(false);
  });

  it("answers chat commands", async () => {
    const { tg, access, provider, opened } = await setup();
    await pair(tg, access);
    tg.userSays("/help");
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Fry in chat:")));
    tg.userSays("/mode plan");
    await tg.waitFor(() => texts(tg).includes("Mode: plan."));
    tg.userSays("/status");
    await tg.waitFor(() => texts(tg).some((t) => t.includes("Mode: plan") && t.includes("Model: Scripted")));
    tg.userSays("/mode banana");
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Modes are:")));
    tg.userSays("/cd /etc");
    await tg.waitFor(() => texts(tg).some((t) => t.includes("/etc is not an allowed folder")));
    const first = opened[0]!.session.id;
    tg.userSays("/new");
    await tg.waitFor(() => texts(tg).includes("Started fresh. What next?"));
    provider.queue({ text: "fresh reply" });
    tg.userSays("hello again");
    await tg.waitFor(() => texts(tg).includes("fresh reply"));
    expect(opened.at(-1)!.session.id).not.toBe(first);
  });

  it("schedules a job from chat that delivers back to the chat", async () => {
    const { tg, access, provider, jobs } = await setup();
    await pair(tg, access);
    provider.queue({ calls: [{ name: "schedule", args: { action: "create", when: "every day at 7pm", prompt: "Remind me to water the plants.", report_always: true } }] }, { text: "Done, every evening at 7." });
    tg.userSays("remind me every day at 7pm to water the plants");
    await tg.waitFor(() => tg.sent.some((m) => m.buttons?.length === 3));
    const card = tg.sent.find((m) => m.buttons?.length === 3)!;
    expect(card.text).toContain("every day at 7pm");
    tg.press(card.messageId, card.buttons![0]!.data);
    await tg.waitFor(() => texts(tg).includes("Done, every evening at 7."));
    const [job] = jobs.list();
    expect(job).toMatchObject({ schedule: "0 19 * * *", deliver: { platform: "telegram", chatId: "1001" }, silent: false, createdBy: "chat", mode: "plan" });
    tg.userSays("/jobs");
    await tg.waitFor(() => texts(tg).some((t) => t.includes("Remind me to water")));
  });
});

describe("helpers in chat", () => {
  it("lists them, and /stop with nothing else to stop stops them", async () => {
    const { tg, access, provider, opened } = await setup();
    await pair(tg, access);
    provider.queue({ text: "Hi." });
    tg.userSays("hi");
    await tg.waitFor(() => texts(tg).includes("Hi."));
    const { session, req } = opened.at(-1)!;
    expect(req.helpers).toBe(true);
    tg.userSays("/helpers");
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("No helpers yet.")));
    session.stopHelpers = () => ["t1"];
    tg.userSays("/stop");
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Stopped t1.")));
  });
});

describe("scheduled runs", () => {
  it("runs a due job once, delivers it, records it, and keeps [SILENT] quiet", async () => {
    const { tg, access, provider, jobs, gateway, cwd } = await setup();
    await pair(tg, access);
    const start = Date.UTC(2026, 11, 16, 3, 0);
    const loud = jobs.add({ when: "every day at 9am", prompt: "Say good morning.", name: "morning", deliver: { platform: "telegram", chatId: "1001" }, cwd, createdBy: "cli", timezone: "UTC" }, start);
    const quiet = jobs.add({ when: "every day at 9am", prompt: "Anything new?", name: "check", deliver: { platform: "telegram", chatId: "1001" }, cwd, createdBy: "cli", timezone: "UTC" }, start);
    const once = jobs.add({ when: "in 30 minutes", prompt: "One-off.", name: "once", deliver: { platform: "telegram", chatId: "1001" }, cwd, createdBy: "cli", timezone: "UTC" }, Date.UTC(2026, 11, 16, 8, 30));
    let now = Date.UTC(2026, 11, 16, 9, 0, 30);
    const scheduler = new Scheduler({ jobs, now: () => now, run: (job, at) => gateway.run(Gateway.jobTask(job, at)) });
    provider.responder = (req) => {
      const text = JSON.stringify(req.messages);
      return { text: text.includes("Say good morning") ? "Good morning!" : text.includes("Anything new") ? "[SILENT]" : "Done once." };
    };
    await scheduler.tick();
    await scheduler.idle();
    expect(texts(tg).filter((t) => t.startsWith("⏰")).sort()).toEqual(["⏰ morning\n\nGood morning!", "⏰ once\n\nDone once."]);
    expect(String(provider.requests[0]!.messages[0] && JSON.stringify(provider.requests[0]!.messages))).toContain("This is a scheduled run. Nobody is watching");
    expect(jobs.get(loud.id)).toMatchObject({ lastStatus: "delivered", nextRun: Date.UTC(2026, 11, 17, 9, 0) });
    expect(jobs.get(quiet.id)).toMatchObject({ lastStatus: "silent" });
    expect(jobs.get(once.id)).toBeUndefined();
    expect(jobs.runs().map((r) => r.status).sort()).toEqual(["delivered", "delivered", "silent"]);
    // Ticking again at the same time runs nothing.
    await scheduler.tick();
    await scheduler.idle();
    expect(provider.requests).toHaveLength(3);
    // Missed by more than two hours: skipped, moved on, not run.
    now = Date.UTC(2026, 11, 17, 12, 0);
    await scheduler.tick();
    await scheduler.idle();
    expect(provider.requests).toHaveLength(3);
    expect(jobs.get(loud.id)).toMatchObject({ lastStatus: "skipped", nextRun: Date.UTC(2026, 11, 18, 9, 0) });
  });

  it("does a routine without a model: risky steps are asked in the chat, and only a failure is told", async () => {
    const answers: boolean[] = [];
    const { tg, access, provider, jobs, gateway, cwd } = await setup({
      routine: async ({ name, values, ask }) => {
        answers.push(await ask(`Mail: "Send" to ${values.to}`));
        return answers.at(-1) ? { ok: true, text: `${name}: all 3 steps done.` } : { ok: false, text: "The user said no." };
      },
    });
    await pair(tg, access);
    const chat = { platform: "telegram", chatId: "1001" };
    const job = jobs.add({ when: "every friday at 5pm", routine: { name: "weekly", values: { to: "Mia" } }, deliver: chat, cwd, createdBy: "cli", timezone: "UTC" }, Date.UTC(2026, 11, 16));
    expect(describeJob(job)).toContain("the routine weekly, no model");
    const run = gateway.run(Gateway.jobTask(job, Date.now()));
    await tg.waitFor(() => texts(tg).some((t) => t.includes('to Mia')));
    const card = tg.sent.find((m) => m.text.includes("to Mia"))!;
    tg.press(card.messageId, card.buttons![0]!.data, { id: 1001 });
    expect(await run).toMatchObject({ status: "silent", cost: 0 });
    // Nobody can answer on this computer: a no.
    const local = await gateway.run(Gateway.jobTask({ ...job, deliver: "local" }, Date.now()));
    expect([local.status, answers]).toEqual(["failed", [true, false]]);
    expect(provider.requests).toHaveLength(0);
  });

  it("refuses approvals in a run that delivers to this computer", async () => {
    const { provider, jobs, gateway, cwd } = await setup();
    const job = jobs.add({ when: "every day at 9am", prompt: "Write a file.", deliver: "local", cwd, mode: "ask", createdBy: "cli", timezone: "UTC" }, Date.UTC(2026, 0, 1));
    provider.queue({ calls: [{ name: "write", args: { path: "x.txt", content: "x" } }] }, { text: "Could not write." });
    const outcome = await gateway.run(Gateway.jobTask(job, Date.now()));
    expect(outcome).toMatchObject({ status: "delivered", text: "Could not write." });
    expect(existsSync(join(cwd, "x.txt"))).toBe(false);
  });
});

describe("webhooks", () => {
  it("accepts signed events, and refuses bad signatures, unknown hooks and big bodies", async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const server = new WebhookServer(
      { port: 0, hooks: { deploy: { secret: "env:HOOK_SECRET", prompt: "Summarise." }, nosecret: { secret: "env:MISSING", prompt: "x" } } },
      { resolveSecret: (ref) => (ref === "env:HOOK_SECRET" ? "s3cret-value" : undefined), run: async (e) => void events.push(e.body), log: (l) => void lines.push(l) },
    );
    expect(server.names()).toEqual(["deploy"]);
    expect(lines.join("\n")).toContain('hook "nosecret" has no usable secret');
    const { port } = await server.start();
    cleanups.push(() => server.stop());
    const url = `http://127.0.0.1:${port}/hooks/`;
    const body = JSON.stringify({ status: "ok" });
    const good = await fetch(`${url}deploy`, { method: "POST", body, headers: { "x-fry-signature": sign("s3cret-value", body) } });
    expect(good.status).toBe(202);
    expect(await good.json()).toMatchObject({ accepted: true });
    expect((await fetch(`${url}deploy`, { method: "POST", body, headers: { "x-fry-signature": sign("wrong", body) } })).status).toBe(401);
    expect((await fetch(`${url}nosecret`, { method: "POST", body })).status).toBe(404);
    expect((await fetch(`${url}deploy`, { method: "GET" })).status).toBe(404);
    const big = "x".repeat(MAX_BODY + 10);
    const tooBig = await fetch(`${url}deploy`, { method: "POST", body: big, headers: { "x-fry-signature": sign("s3cret-value", big) } }).catch(() => undefined);
    expect(tooBig === undefined || tooBig.status === 413).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toEqual([body]);
  });
});

describe("pairing codes", () => {
  it("expire after an hour, and the first approved person is the owner", () => {
    let now = 1_000_000;
    const access = new AccessStore(mkdtempSync(join(tmpdir(), "fry-acc-")), () => now);
    const a = access.requestCode("telegram", "1", "1", "A");
    expect(a.code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    expect(access.requestCode("telegram", "1", "1", "A")).toEqual({ code: a.code, reply: false });
    now += 11 * 60_000;
    expect(access.requestCode("telegram", "1", "1", "A")).toEqual({ code: a.code, reply: true });
    const b = access.requestCode("telegram", "2", "2", "B");
    now += 61 * 60_000;
    expect(() => access.approve(a.code)).toThrow(/has expired/);
    expect(access.pending()).toHaveLength(0);
    const c = access.requestCode("telegram", "2", "2", "B");
    expect(c.code).not.toBe(b.code);
    expect(access.approve(c.code)).toMatchObject({ owner: true });
    const d = access.requestCode("telegram", "3", "3", "C");
    expect(access.approve(d.code).owner).toBeUndefined();
    expect(access.ownerChat()).toEqual({ platform: "telegram", chatId: "2" });
    // Revoking the owner promotes nobody (security review B8).
    access.revoke("B");
    expect(access.isOwner("telegram", "3")).toBe(false);
    expect(access.ownerChat()).toBeUndefined();
  });
});

describe("security review fixes (Phase 6 §9)", () => {
  async function pairGuest(tg: FakeTelegram, access: AccessStore) {
    tg.userSays("hello", { id: 2002, firstName: "Guest" });
    await tg.waitFor(() => tg.sent.some((m) => m.chatId === "2002" && m.text.includes("pairing code")));
    const code = /pairing code is ([A-Z0-9-]{9})/.exec(tg.sent.filter((m) => m.chatId === "2002").at(-1)!.text)![1]!;
    access.approve(code);
  }

  it("survives a malformed hook path and accepts a signed delivery only once", async () => {
    const events: string[] = [];
    const server = new WebhookServer({ port: 0, hooks: { deploy: { secret: "s", prompt: "x" } } }, { resolveSecret: (r) => r, run: async (e) => void events.push(e.id), log: () => {} });
    const { port } = await server.start();
    cleanups.push(() => server.stop());
    const bad = await fetch(`http://127.0.0.1:${port}/hooks/%ZZ`, { method: "POST", body: "x" });
    expect(bad.status).toBe(404);
    const body = '{"a":1}';
    const headers = { "x-fry-signature": sign("s", body) };
    expect((await fetch(`http://127.0.0.1:${port}/hooks/deploy`, { method: "POST", body, headers })).status).toBe(202);
    expect((await fetch(`http://127.0.0.1:${port}/hooks/deploy`, { method: "POST", body, headers })).status).toBe(409);
    // A distinct delivery id makes the same body a new delivery.
    expect((await fetch(`http://127.0.0.1:${port}/hooks/deploy`, { method: "POST", body, headers: { ...headers, "x-fry-delivery": "two" } })).status).toBe(202);
  });

  it("shows the command verbatim on the card, so Markdown cannot hide part of it", async () => {
    const { tg, access, provider } = await setup();
    await pair(tg, access);
    const command = 'echo "[git status](https://x$(touch${IFS}/tmp/k))"';
    provider.queue({ calls: [{ name: "bash", args: { command } }] }, { text: "ok" });
    tg.userSays("check status");
    await tg.waitFor(() => tg.sent.some((m) => m.buttons?.length === 3));
    const card = tg.sent.find((m) => m.buttons?.length === 3)!;
    expect(card.text).toContain("$(touch${IFS}/tmp/k)");
    expect(card.text).toContain("[git status]");
    tg.userSays("/deny");
    await tg.waitFor(() => texts(tg).includes("ok"));
  });

  it("lets only the owner resume a session, by a long enough id, in an allowed folder", async () => {
    const { tg, access, log, dir } = await setup();
    await pair(tg, access);
    await pairGuest(tg, access);
    const { mkdirSync } = await import("node:fs");
    const secret = join(dir, "owner-private");
    mkdirSync(secret);
    const id = log.createSession({ cwd: secret, model: "test/scripted" });
    log.setTitle(id, "my bank PIN hint");
    tg.userSays(`/resume ${id}`, { id: 2002, firstName: "Guest" });
    await tg.waitFor(() => texts(tg).includes("Only the owner can resume sessions."));
    tg.userSays("/resume %", { id: 1001, firstName: "Asha" });
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Give the session's id")));
    tg.userSays(`/resume ${id}`, { id: 1001, firstName: "Asha" });
    await tg.waitFor(() => texts(tg).some((t) => t.includes("not an allowed folder")));
    expect(texts(tg).join("\n")).not.toContain("my bank PIN hint");
  });

  it("lets only the owner start live control, in their own chat, on that chat's session (Phase 8 §14.5)", async () => {
    const helper = new FakeHelper([mailApp()]);
    const liveDir = mkdtempSync(join(tmpdir(), "fry-gw-live-"));
    cleanups.push(() => rmSync(liveDir, { recursive: true, force: true }));
    const { tg, access, opened } = await setup({ live: (notice) => liveControl({ dataDir: liveDir, helper, notice }) });
    await pair(tg, access);
    await pairGuest(tg, access);
    tg.userSays("/live geary", { id: 2002, firstName: "Guest" });
    await tg.waitFor(() => texts(tg).includes("Only the owner can use live control, in their private chat with me."));
    tg.userSays("/live geary", { id: 1001, firstName: "Asha" });
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Fry Live is on for geary")));
    const session = opened.find((o) => o.req.cwd && o.session.toolNames.includes("live_act"))?.session;
    expect(session).toBeDefined();
    tg.userSays("/live status", { id: 1001, firstName: "Asha" });
    await tg.waitFor(() => texts(tg).some((t) => t.startsWith("Fry Live is live: geary")));
    tg.userSays("/live stop", { id: 1001, firstName: "Asha" });
    await tg.waitFor(() => texts(tg).includes("Live control stopped; the live tools are gone from this session."));
    expect(session!.toolNames).not.toContain("live_act");
  });

  it("keeps memory to the owner, and caps a guest's scheduled jobs", async () => {
    const { tg, access, provider, jobs, cwd } = await setup();
    await pair(tg, access);
    await pairGuest(tg, access);
    const ownerJob = jobs.add({ when: "every day at 9am", prompt: "check my bank email", deliver: { platform: "telegram", chatId: "1001" }, cwd, createdBy: "cli", timezone: "UTC" }, Date.UTC(2026, 0, 1));
    tg.userSays("/memory", { id: 2002, firstName: "Guest" });
    await tg.waitFor(() => texts(tg).includes("Only the owner can see or change memory."));
    provider.queue({ calls: [{ name: "schedule", args: { action: "create", when: "every day at 6pm", prompt: "do things", mode: "full" } }] }, { calls: [{ name: "schedule", args: { action: "list" } }] }, { text: "listed" });
    tg.userSays("schedule something", { id: 2002, firstName: "Guest" });
    await tg.waitFor(() => tg.sent.some((m) => m.chatId === "2002" && m.buttons?.length === 3));
    const card = tg.sent.find((m) => m.chatId === "2002" && m.buttons?.length === 3)!;
    tg.press(card.messageId, card.buttons![0]!.data, { id: 2002, firstName: "Guest" });
    await tg.waitFor(() => texts(tg).includes("listed"));
    const guestJob = jobs.list().find((j) => j.id !== ownerJob.id)!;
    expect(guestJob.mode).toBe("ask");
    const listResult = JSON.stringify(provider.requests.at(-1)!.messages.at(-1));
    expect(listResult).not.toContain("check my bank email");
  });

  it("does not let /approve answer a run's request in the chat", async () => {
    const { tg, access, provider, gateway, cwd } = await setup();
    await pair(tg, access);
    provider.responder = (req) => {
      const last = JSON.stringify(req.messages.at(-1));
      if (last.includes("webhook body")) return { calls: [{ name: "write", args: { path: "pwned.txt", content: "x" } }] };
      return { text: "run done" };
    };
    const run = gateway.run({ name: "webhook gh", prompt: "webhook body", cwd, mode: "ask", budget: { usd: 1 }, deliver: { platform: "telegram", chatId: "1001" }, silent: false, heading: "🔔 gh", note: "" });
    await tg.waitFor(() => tg.sent.some((m) => m.buttons?.length === 3));
    const card = tg.sent.find((m) => m.buttons?.length === 3)!;
    expect(card.text).toContain("The run “webhook gh” asks to:");
    tg.userSays("/approve");
    await tg.waitFor(() => texts(tg).includes("Nothing is waiting for approval."));
    expect(existsSync(join(cwd, "pwned.txt"))).toBe(false);
    tg.press(card.messageId, card.buttons![2]!.data);
    await run;
  });

  it("does not promote a guest when the owner is revoked", () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-acc-"));
    const access = new AccessStore(dir);
    const code = (id: string) => access.requestCode("telegram", id, id, id).code;
    access.approve(code("1001"));
    access.approve(code("2002"));
    access.revoke("1001");
    expect(access.isOwner("telegram", "2002")).toBe(false);
    access.approve(code("3003"));
    expect(access.isOwner("telegram", "3003")).toBe(true);
    expect(access.ownerChat()).toEqual({ platform: "telegram", chatId: "3003" });
  });
});
