/**
 * The gateway (Phase 5 §5): chat platforms in, Fry sessions out. One session per chat, opened
 * through the worker host like any other session; progress edited in place; approvals as
 * buttons that fail closed; scheduled and webhook runs delivered to a chat.
 */
import { goOnText, PLACE_NAMES, settle, takeOffer, takeOver, watchWanted } from "../handover.js";
import { nightAnswer } from "../night.js";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  clampMode,
  type ApprovalResponse,
  BRIEF_PROMPT,
  scheduledNote,
  type BudgetLimits,
  type Delivery,
  isSilent,
  type Job,
  type JobStore,
  loadWorkflow,
  type MemoryStore,
  PERMISSION_MODES,
  type PermissionMode,
  type PermissionRequest,
  type QuestionAnswer,
  type QuestionRequest,
  type Session,
  type SessionEvent,
  sessionStats,
  startWorkflow,
  type ToolCallPart,
  workText,
  editedPaths,
  helperEndLine,
  helpersCommand,
  type EventLog,
  type SessionRow,
} from "@fry/core";
import { pauseWork } from "@fry/tui";
import type { WorkerHost, WorkerSession } from "../worker.js";
import { workflowHost } from "../workflows.js";
import { routineHost, type RoutineRunner } from "../routine-run.js";
import type { AccessStore } from "./access.js";
import type { ButtonPress, ChatAdapter, IncomingMessage, MessageRef } from "./types.js";

export interface GatewayConfig {
  /** The folder chat sessions start in; the home folder when absent. */
  cwd?: string;
  /** Permission mode for chat sessions; ask when absent, so approvals come to the phone. */
  mode?: PermissionMode;
  /** Model for chat sessions; the last model used in the TUI when absent. */
  model?: string;
  /** Seconds before an unanswered approval is denied. Default 600. */
  approvalTimeout?: number;
  /** Folders `/cd` may switch to, besides trusted ones. */
  folders?: string[];
  /** The Telegram adapter's API base, for a local Bot API server or tests. */
  telegramApiBase?: string;
  webhooks?: import("./webhooks.js").WebhooksConfig;
}

export interface GatewayOptions {
  adapters: ChatAdapter[];
  access: AccessStore;
  host: WorkerHost;
  jobs: JobStore;
  dataDir: string;
  config: GatewayConfig;
  /** Used when neither the config nor the chat names a model. */
  defaultModel?: string;
  isTrusted?: (path: string) => boolean;
  /** Memory for a folder, for /memory. */
  memory?: (cwd: string) => MemoryStore;
  /** The session "/here" means. */
  elsewhere?(here?: string): SessionRow | undefined;
  /** Desktop notification, for local delivery. */
  notify?: (title: string, body: string) => void;
  log?: (line: string) => void;
  now?: () => number;
  /**
   * Fry Live from the owner's chat (Phase 8 §14.5): made on first use, with where to say things.
   * Absent: /live says it is not available.
   */
  live?: (notice: (text: string) => void) => GatewayLive;
  /** Does one of the user's routines on this computer's screen (Phase 15 §7). */
  routine?: RoutineRunner;
  routineProblem?(name: string, values: Record<string, string>): string | undefined;
  /** Overrides for tests. */
  approvalTimeoutMs?: number;
  editGapMs?: number;
  typingEveryMs?: number;
}

/** What the gateway needs of live control: the terminal's /live, for one chat's session. */
export interface GatewayLive {
  command(arg: string, session: Session): Promise<{ text: string }>;
  running(): boolean;
  close(): Promise<void>;
}

interface ChatRecord {
  sessionId?: string;
  cwd: string;
  model?: string;
  mode: PermissionMode;
}

interface Turn {
  started: number;
  progress?: MessageRef;
  lines: { callId: string; text: string; state: "running" | "done" | "failed" }[];
  tools: number;
  lastEdit: number;
  editTimer?: NodeJS.Timeout;
  editing?: Promise<void>;
  reply: string;
  /** What was checked, for under the reply. */
  proof?: string;
  error?: string;
  cost: number;
}

interface Chat {
  key: string;
  adapter: ChatAdapter;
  chatId: string;
  record: ChatRecord;
  open?: WorkerSession;
  opening?: Promise<WorkerSession>;
  unsubscribe?: () => void;
  turn?: Turn;
  typingTimer?: NodeJS.Timeout;
}

interface Approval {
  id: string;
  chatKey: string;
  request: PermissionRequest;
  respond(response: ApprovalResponse): void;
  ref?: MessageRef;
  timer?: NodeJS.Timeout;
  owner: string;
  /** Set for a scheduled or webhook run: its name. Chat commands never answer these. */
  run?: string;
}

/** A question on a card in a chat, one at a time (Phase 11 §3). */
interface ChatQuestion {
  /** Random: what its buttons carry. */
  id: string;
  request: QuestionRequest;
  at: number;
  answers: QuestionAnswer[];
  ref?: MessageRef;
  timer?: NodeJS.Timeout;
}

/** A fenced block no backtick run inside `text` can close, so no Markdown applies inside it. */
function verbatim(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** What a scheduled or webhook run does. */
export interface RunTask {
  name: string;
  prompt?: string;
  workflow?: { name: string; inputs: Record<string, unknown> };
  routine?: { name: string; values: Record<string, string> };
  cwd: string;
  model?: string;
  mode: PermissionMode;
  budget: BudgetLimits;
  deliver: Delivery;
  silent: boolean;
  /** Put before the prompt: what kind of run this is. */
  note: string;
  /** Heading for a delivered result, e.g. "⏰ standup notes". */
  heading: string;
}

export interface RunOutcome {
  status: "delivered" | "silent" | "failed";
  sessionId?: string;
  cost: number;
  text: string;
}

const PLATFORM_NOTE = (platform: string) =>
  `You are talking with the user through ${platform}, on their phone. Keep replies short: a few sentences or a short list. Avoid wide tables and long code blocks; offer to go into detail instead. Approval requests reach the user as buttons in the chat.`;

const RUN_NOTE = "This session is an unattended run (a scheduled job or a webhook). Its final reply is sent to the user as a message, so make it complete and self-contained.";

const HELP = [
  "Fry in chat:",
  "/new — start a fresh session",
  "/stop — interrupt the current reply; again stops helpers, too",
  "/helpers — helpers I started: send, stop, show, take, drop",
  "/now <message> — read it at once, even while a command runs",
  "/next <message> — read it after the current work",
  "/btw <question> — ask on the side while I work",
  "/pause — finish the current step, then wait; again to go on",
  "/status — what I'm doing, model, mode, folder, cost",
  "/taste — one rule for AGENTS.md from your corrections; /taste yes, /taste no",
  "/night — the night shift's report; /night show 2, /night yes 2, /night no 2",
  "/receipt — what the last change touched, and what was checked",
  "/project — the project's test and check commands",
  "/model [name] — show or change the model",
  "/mode [plan|ask|auto-edit|auto|full] — show or change permissions",
  "/cd <folder> — work in another folder (allowed folders only)",
  "/usage — tokens and cost of this session",
  "/memory — what Fry remembers; /remember <text> saves something",
  "/jobs — scheduled jobs for this chat (/jobs rm <id>)",
  "/approve, /deny — answer the oldest approval",
  "/here — go on here with what is open in the terminal, the browser or by voice",
  "/resume <id> — continue a session started elsewhere",
  "/live <apps> — let Fry use apps on your computer's screen (owner only); /live stop",
  "Anything else is sent to Fry.",
].join("\n");

export class Gateway {
  private live: GatewayLive | undefined;
  /** The chat whose session has live control: one desktop, one chat at a time. */
  private liveChat: string | undefined;
  private readonly chats = new Map<string, Chat>();
  private readonly approvals = new Map<string, Approval>();
  /** The question each chat is being asked, by chat key. */
  private readonly questions = new Map<string, ChatQuestion>();
  private readonly adapters = new Map<string, ChatAdapter>();
  private records: Record<string, ChatRecord>;
  private readonly recordsPath: string;
  private stopped = false;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly opts: GatewayOptions) {
    for (const a of opts.adapters) this.adapters.set(a.platform, a);
    this.recordsPath = join(opts.dataDir, "gateway", "chats.json");
    this.records = readJson(this.recordsPath) ?? {};
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((line) => void process.stderr.write(`${line}\n`));
  }

  async start(): Promise<void> {
    for (const adapter of this.opts.adapters) {
      await adapter.start({
        message: (m) => void this.onMessage(adapter, m).catch((e) => this.log(`gateway: ${adapter.platform}: ${errorText(e)}`)),
        button: (b) => void this.onButton(adapter, b).catch((e) => this.log(`gateway: ${adapter.platform}: ${errorText(e)}`)),
        error: (e) => this.log(`gateway: ${adapter.platform}: ${e.message}`),
      });
    }
  }

  /**
   * The owner sent a session here from another place, or somebody there wants one of the chats' (Phase
   * 16 §2). Returns what ends the looking.
   */
  watchHandover(log: Pick<EventLog, "leaseHolder">): () => void {
    this.leases = log;
    const { dataDir } = this.opts;
    const off = watchWanted(dataDir, () => [...this.chats.values()].flatMap((c) => (c.open ? [c.open.session] : [])), async (session, by) => {
      const chat = [...this.chats.values()].find((c) => c.open?.session === session);
      if (!chat) return;
      await settle(session);
      await this.closeSession(chat);
      delete chat.record.sessionId;
      this.saveRecord(chat);
      await chat.adapter.send(chat.chatId, `It goes on in ${PLACE_NAMES[by]} now. /here brings it back.`).catch(() => {});
    });
    const timer = setInterval(() => {
      const id = takeOffer(dataDir);
      if (id) void this.receive(id).catch((e) => this.log(`gateway: hand over: ${errorText(e)}`));
    }, 400);
    timer.unref();
    return () => {
      clearInterval(timer);
      off();
    };
  }

  private leases: Pick<EventLog, "leaseHolder"> | undefined;

  private async receive(id: string): Promise<void> {
    const owner = this.opts.access.ownerChat();
    const adapter = owner && this.adapters.get(owner.platform);
    const row = this.opts.host.findSession(id);
    if (!adapter || !row) return;
    await this.moveHere(this.chat(adapter, owner.chatId), row);
  }

  /** Open a session from another place in this chat, and go on with what it was doing. */
  private async moveHere(chat: Chat, row: SessionRow): Promise<void> {
    const say = (text: string) => chat.adapter.send(chat.chatId, text);
    try {
      const atWork = this.leases ? await takeOver(this.leases, this.opts.dataDir, row.id, "phone") : false;
      await this.closeSession(chat);
      chat.record = { ...chat.record, sessionId: row.id, cwd: row.cwd, model: row.model };
      this.saveRecord(chat);
      const session = await this.session(chat);
      const last = session.events().findLast((e) => e.type === "assistant.message" && e.parts.some((p) => p.type === "text" && p.text.trim()));
      const words = last?.type === "assistant.message" ? last.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim() : "";
      await say([`📱 “${row.title ?? row.id.slice(-8)}” is here now, in ${shortHome(row.cwd)}.`, words && `Last: ${words.length > 600 ? `…${words.slice(-600)}` : words}`, atWork ? "It was at work, and goes on." : "Write to go on. /here in the terminal brings it back."].filter(Boolean).join("\n\n"));
      if (atWork) void session.prompt(goOnText("phone")).catch((error) => void say(`⚠ ${errorText(error)}`).catch(() => {}));
    } catch (error) {
      await say(`⚠ ${errorText(error)}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.live?.close().catch(() => {});
    this.liveChat = undefined;
    for (const a of this.approvals.values()) {
      if (a.timer) clearTimeout(a.timer);
      a.respond({ decision: "deny", feedback: "The gateway stopped." });
    }
    this.approvals.clear();
    await Promise.allSettled(
      [...this.chats.values()].map(async (chat) => {
        this.stopTyping(chat);
        if (chat.turn?.editTimer) clearTimeout(chat.turn.editTimer);
        chat.unsubscribe?.();
        // Closing stops the work, and keeps messages that waited: the chat hears of them next time.
        if (chat.open) await chat.open.dispose();
      }),
    );
    await Promise.allSettled(this.opts.adapters.map((a) => a.stop()));
  }

  platforms(): string[] {
    return [...this.adapters.keys()];
  }

  // ── incoming ───────────────────────────────────────────────────

  private async onMessage(adapter: ChatAdapter, m: IncomingMessage): Promise<void> {
    if (this.stopped) return;
    if (!m.private) return; // groups come in 5b
    const { access } = this.opts;
    if (!access.isAllowed(adapter.platform, m.userId)) {
      const { code, reply } = access.requestCode(adapter.platform, m.userId, m.chatId, m.userName);
      this.log(`gateway: ${adapter.platform} message from unknown ${m.userName} (${m.userId}); pairing code ${code}`);
      if (reply) {
        await adapter.send(m.chatId, `Fry doesn't know you yet. Your pairing code is \`${code}\`.\n\nThe owner can approve it on their computer with \`fry gateway pair ${code}\` (or in Fry with /gateway). It is valid for one hour.`);
      }
      return;
    }
    const chat = this.chat(adapter, m.chatId);
    const text = m.text.trim();
    if (!text) return;
    if (text.startsWith("/")) {
      const handled = await this.command(chat, m, text);
      if (handled) return;
    }
    await this.prompt(chat, text);
  }

  private async onButton(adapter: ChatAdapter, b: ButtonPress): Promise<void> {
    const key = `${adapter.platform}:${b.chatId}`;
    const q = /^q:([0-9a-f]+):(\d|d)$/.exec(b.data);
    if (q) {
      const asked = this.questions.get(key);
      if (!asked || asked.id !== q[1] || asked.ref?.messageId !== b.ref.messageId || !this.opts.access.isAllowed(adapter.platform, b.userId)) return;
      return this.answered(this.chat(adapter, b.chatId), q[2] === "d" ? {} : { choices: [Number(q[2])] });
    }
    const m = /^ap:([0-9a-f]+):([osd])$/.exec(b.data);
    if (!m) return;
    const approval = this.approvals.get(m[1]!);
    // Only an approved user, in the chat the card went to, for a request still open.
    if (!approval || approval.chatKey !== key || !this.opts.access.isAllowed(adapter.platform, b.userId)) return;
    if (!approval.ref || approval.ref.messageId !== b.ref.messageId) return;
    const decision = m[2] === "o" ? "allow-once" : m[2] === "s" ? "allow-session" : "deny";
    await this.decide(approval, decision, b.userName);
  }

  private chat(adapter: ChatAdapter, chatId: string): Chat {
    const key = `${adapter.platform}:${chatId}`;
    let chat = this.chats.get(key);
    if (!chat) {
      const record = this.records[key] ?? { cwd: this.defaultCwd(), mode: this.opts.config.mode ?? "ask", ...(this.opts.config.model ? { model: this.opts.config.model } : {}) };
      chat = { key, adapter, chatId, record };
      this.chats.set(key, chat);
    }
    return chat;
  }

  /** Folders a chat may work in: gateway.folders, trusted folders, and the default one. */
  private folderAllowed(target: string): boolean {
    const allowed = (this.opts.config.folders ?? []).map((f) => resolve(expandHome(f)));
    return allowed.includes(target) || this.opts.isTrusted?.(target) === true || target === this.defaultCwd();
  }

  private defaultCwd(): string {
    return this.opts.config.cwd ? expandHome(this.opts.config.cwd) : homedir();
  }

  private saveRecord(chat: Chat): void {
    this.records = { ...(readJson<Record<string, ChatRecord>>(this.recordsPath) ?? {}), [chat.key]: chat.record };
    writeJson(this.recordsPath, this.records);
  }

  // ── sessions ───────────────────────────────────────────────────

  private async session(chat: Chat): Promise<Session> {
    if (chat.open) return chat.open.session;
    // Private chats only (groups are ignored), so the chat id is the user's id.
    const owner = this.opts.access.isOwner(chat.adapter.platform, chat.chatId);
    chat.opening ??= this.opts.host
      .open({
        cwd: chat.record.cwd,
        ...(chat.record.model ?? this.opts.defaultModel ? { model: chat.record.model ?? this.opts.defaultModel } : {}),
        mode: chat.record.mode,
        questions: true,
        helpers: true,
        ...(chat.record.sessionId ? { resumeId: chat.record.sessionId } : {}),
        systemPromptAppend: PLATFORM_NOTE(chat.adapter.platform === "telegram" ? "Telegram" : chat.adapter.platform),
        // The memory files are the owner's: other people's chats neither see nor change them.
        ...(owner ? {} : { memory: "none" as const }),
        services: {
          jobs: {
            store: this.opts.jobs,
            ...(this.opts.routineProblem ? { routineProblem: this.opts.routineProblem } : {}),
            defaults: {
              deliver: { platform: chat.adapter.platform, chatId: chat.chatId },
              cwd: chat.record.cwd,
              createdBy: "chat",
              // A job runs unattended later, so it never gets more than the chat itself has,
              // and a non-owner's jobs at most auto-edit; others see only their own chat's jobs.
              maxMode: clampMode(chat.record.mode, owner ? "full" : "auto-edit"),
              scope: owner ? "all" : "own",
            },
            running: true,
          },
        },
      })
      .catch(async (error) => {
        // A session that cannot be resumed (deleted, or a model gone): start a fresh one.
        if (!chat.record.sessionId) throw error;
        this.log(`gateway: could not resume ${chat.record.sessionId} (${errorText(error)}); starting fresh`);
        delete chat.record.sessionId;
        chat.opening = undefined;
        return this.session(chat).then(() => chat.open!);
      });
    try {
      chat.open = await chat.opening;
    } finally {
      chat.opening = undefined;
    }
    const session = chat.open.session;
    chat.record.sessionId = session.id;
    this.saveRecord(chat);
    chat.unsubscribe = session.subscribe((e) => this.onEvent(chat, e));
    const unsent = session.takeLeftover();
    if (unsent.length > 0) void chat.adapter.send(chat.chatId, `When I last stopped, I had not read ${unsent.length === 1 ? "this message" : "these messages"} of yours. Send ${unsent.length === 1 ? "it" : "them"} again if you still want ${unsent.length === 1 ? "it" : "them"}:\n\n${unsent.map(verbatim).join("\n")}`).catch(() => {});
    return session;
  }

  private async closeSession(chat: Chat): Promise<void> {
    if (this.liveChat === chat.key) {
      this.liveChat = undefined;
      await this.live?.close().catch(() => {});
    }
    chat.unsubscribe?.();
    chat.unsubscribe = undefined;
    this.stopTyping(chat);
    for (const a of [...this.approvals.values()].filter((x) => x.chatKey === chat.key)) await this.decide(a, "deny", undefined, "The session was closed.");
    if (chat.open) {
      chat.open.session.abort();
      await chat.open.dispose();
      chat.open = undefined;
    }
    chat.turn = undefined;
  }

  private async prompt(chat: Chat, text: string): Promise<void> {
    let session: Session;
    try {
      session = await this.session(chat);
    } catch (error) {
      await chat.adapter.send(chat.chatId, `⚠ ${errorText(error)}`);
      return;
    }
    const asked = this.questions.get(chat.key);
    if (asked) {
      // Words instead of a button: the answer. Numbers pick options, several where several may be chosen.
      const q = asked.request.questions[asked.at]!;
      const numbers = /^[\d\s,]+$/.test(text) ? [...new Set(text.match(/\d+/g)!.map((n) => Number(n) - 1))].filter((n) => n >= 0 && n < q.options.length) : [];
      return this.answered(chat, numbers.length > 0 ? { choices: q.multiple ? numbers.sort() : numbers.slice(0, 1) } : { text });
    }
    if (session.busy) await chat.adapter.send(chat.chatId, session.steerable ? "Got it. I'll take it into account at the next step." : "Queued: I'll get to it after the current reply.");
    session.prompt(text).catch((error) => void chat.adapter.send(chat.chatId, `⚠ ${errorText(error)}`).catch(() => {}));
  }

  private onEvent(chat: Chat, e: SessionEvent): void {
    switch (e.type) {
      case "helper.ended":
        if (!e.waited) void chat.adapter.send(chat.chatId, helperEndLine(e).text).catch(() => {});
        break;
      case "user.message":
        chat.turn = { started: this.now(), lines: [], tools: 0, lastEdit: 0, reply: "", cost: 0 };
        this.startTyping(chat);
        break;
      case "tool.started": {
        const turn = chat.turn;
        if (!turn) break;
        turn.tools++;
        turn.lines.push({ callId: e.call.id, text: toolLabel(e.call), state: "running" });
        this.scheduleEdit(chat);
        break;
      }
      case "tool.result": {
        const line = chat.turn?.lines.find((l) => l.callId === e.callId);
        if (line) {
          line.state = e.isError ? "failed" : "done";
          this.scheduleEdit(chat);
        }
        break;
      }
      case "agent.tool.progress":
      case "agent.tool": {
        // An agent backend's own tool calls (agent/claude and others).
        const turn = chat.turn;
        const tool = e.type === "agent.tool" ? e : e.tool;
        if (!turn) break;
        const state = tool.status === "completed" ? "done" : tool.status === "failed" ? "failed" : "running";
        const line = turn.lines.find((l) => l.callId === tool.callId);
        if (line) line.state = state;
        else {
          turn.tools++;
          turn.lines.push({ callId: tool.callId, text: tool.title.replace(/\s+/g, " ").slice(0, 70), state });
        }
        this.scheduleEdit(chat);
        break;
      }
      case "assistant.message": {
        const turn = chat.turn;
        if (!turn) break;
        turn.cost += e.usage.cost;
        const text = e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
        if (text) turn.reply = text;
        if (e.error) turn.error = e.error;
        break;
      }
      case "notice":
        if (e.level !== "info") void chat.adapter.send(chat.chatId, `⚠ ${e.text}`).catch(() => {});
        break;
      case "permission.requested":
        void this.ask(chat.key, e.request, (r) => chat.open?.session.respond(e.request.callId, r));
        break;
      case "permission.resolved": {
        const open = [...this.approvals.values()].find((a) => a.chatKey === chat.key && a.request.callId === e.callId);
        if (open) void this.decide(open, "deny", undefined, "Cancelled.", false);
        break;
      }
      case "question.asked":
        this.questions.set(chat.key, { id: "", request: e.request, at: 0, answers: [] });
        void this.askQuestion(chat);
        break;
      case "question.closed": {
        const asked = this.questions.get(chat.key);
        if (asked?.request.id !== e.id) break;
        this.questions.delete(chat.key);
        if (asked.timer) clearTimeout(asked.timer);
        if (asked.ref) void chat.adapter.settle(asked.ref, "Cancelled.").catch(() => {});
        break;
      }
      case "assumption.made":
        void chat.adapter.send(chat.chatId, `💭 I'll assume: ${e.assumption.assumed}\n\n${e.assumption.question} Tell me if you want something else: ${e.assumption.options.join(", ")}.`).catch(() => {});
        break;
      case "turn.proof":
        if (chat.turn && e.line) chat.turn.proof = e.line.text;
        break;
      case "turn.ended":
        void this.finishTurn(chat, e.reason);
        break;
    }
  }

  private async finishTurn(chat: Chat, reason: string): Promise<void> {
    const turn = chat.turn;
    chat.turn = undefined;
    this.stopTyping(chat);
    if (!turn) return;
    if (turn.editTimer) clearTimeout(turn.editTimer);
    await turn.editing;
    const secs = Math.round((this.now() - turn.started) / 1000);
    if (turn.progress) {
      const mark = reason === "done" ? "✓ Done" : reason === "interrupted" ? "⏹ Stopped" : "⚠ Ended";
      const summary = `${mark} · ${turn.tools} tool${turn.tools === 1 ? "" : "s"} · ${secs}s${turn.cost > 0 ? ` · $${turn.cost.toFixed(4)}` : ""}`;
      await chat.adapter.edit(turn.progress, summary).catch(() => {});
    }
    const extra =
      reason === "interrupted"
        ? "Stopped."
        : reason === "budget"
          ? "Stopped: this session reached its budget."
          : reason === "step-limit"
            ? "Stopped at the step limit. Say “continue” to carry on."
            : reason === "error"
              ? `⚠ ${turn.error ?? "Something went wrong."}`
              : "";
    const text = [turn.reply, turn.proof, extra].filter(Boolean).join("\n\n");
    if (text) await chat.adapter.send(chat.chatId, text).catch((e) => this.log(`gateway: send failed: ${errorText(e)}`));
  }

  private scheduleEdit(chat: Chat): void {
    const turn = chat.turn;
    if (!turn || turn.editTimer) return;
    const gap = this.opts.editGapMs ?? chat.adapter.limits.minEditMs;
    const wait = Math.max(0, turn.lastEdit + gap - this.now());
    turn.editTimer = setTimeout(() => {
      turn.editTimer = undefined;
      turn.editing = this.renderProgress(chat, turn);
    }, wait);
  }

  private async renderProgress(chat: Chat, turn: Turn): Promise<void> {
    await turn.editing;
    if (chat.turn !== turn) return;
    turn.lastEdit = this.now();
    const secs = Math.round((this.now() - turn.started) / 1000);
    const shown = turn.lines.slice(-8).map((l) => `${l.state === "running" ? "⚙" : l.state === "done" ? "✓" : "✗"} ${l.text}`);
    const text = `⏳ Working · ${turn.tools} tool${turn.tools === 1 ? "" : "s"} · ${secs}s\n${turn.lines.length > 8 ? "…\n" : ""}${shown.join("\n")}`;
    try {
      if (turn.progress) await chat.adapter.edit(turn.progress, text);
      else turn.progress = await chat.adapter.send(chat.chatId, text);
    } catch (error) {
      this.log(`gateway: progress update failed: ${errorText(error)}`);
    }
  }

  private startTyping(chat: Chat): void {
    this.stopTyping(chat);
    const tick = () => void chat.adapter.typing(chat.chatId).catch(() => {});
    tick();
    chat.typingTimer = setInterval(tick, this.opts.typingEveryMs ?? 4_000);
    chat.typingTimer.unref();
  }

  private stopTyping(chat: Chat): void {
    if (chat.typingTimer) clearInterval(chat.typingTimer);
    chat.typingTimer = undefined;
  }

  // ── questions ──────────────────────────────────────────────────

  /** Send the current question as a card. Unanswered in time, it is left to the model. */
  private async askQuestion(chat: Chat): Promise<void> {
    const asked = this.questions.get(chat.key);
    if (!asked) return;
    const { request } = asked;
    const q = request.questions[asked.at]!;
    asked.id = randomBytes(6).toString("hex");
    const head = request.from ? `❓ ${request.from} asks:` : request.plan ? "📋 I have a plan:" : "❓";
    const options = q.options.map((o, i) => `${i + 1}. ${o.label}${o.detail ? ` (${o.detail})` : ""}`).join("\n");
    const hint = request.plan ? "To change it, send what should be different." : q.multiple ? "Tap one, or send several numbers, or your own answer." : "Tap one, or send your own answer.";
    const text = [`${head}${request.plan ? `\n\n${request.plan}\n\n` : " "}${q.question}`, q.why ?? "", options, hint].filter(Boolean).join("\n\n");
    const timeoutMs = this.opts.approvalTimeoutMs ?? (this.opts.config.approvalTimeout ?? 600) * 1000;
    asked.timer = setTimeout(() => void this.answered(chat, {}, `⌛ No answer in ${formatMinutes(timeoutMs)}. ${request.plan ? "The plan is not approved." : request.from ? "Left unanswered." : "I'll decide."}`), timeoutMs);
    asked.timer.unref();
    const buttons = [...q.options.map((o, i) => ({ text: o.label.length > 60 ? `${o.label.slice(0, 59)}…` : o.label, data: `q:${asked.id}:${i}` })), ...(request.plan ? [] : [{ text: request.from ? "No answer" : "You decide", data: `q:${asked.id}:d` }])];
    try {
      const ref = await chat.adapter.ask(chat.chatId, text, buttons, true);
      asked.ref = ref;
      // Closed while the card was on its way.
      if (this.questions.get(chat.key) !== asked) await chat.adapter.settle(ref, "Cancelled.").catch(() => {});
    } catch (error) {
      this.log(`gateway: could not send a question: ${errorText(error)}`);
      await this.answered(chat, {});
    }
  }

  private async answered(chat: Chat, answer: QuestionAnswer, note?: string): Promise<void> {
    const asked = this.questions.get(chat.key);
    if (!asked) return;
    if (asked.timer) clearTimeout(asked.timer);
    const q = asked.request.questions[asked.at]!;
    const { ref } = asked;
    delete asked.ref;
    asked.answers.push(answer);
    asked.at++;
    const last = asked.at >= asked.request.questions.length;
    if (last) this.questions.delete(chat.key);
    const said = [(answer.choices ?? []).map((i) => q.options[i]?.label).filter(Boolean).join(", "), answer.text ?? ""].filter(Boolean).join(" — ");
    if (ref) await chat.adapter.settle(ref, `${q.question}\n→ ${note ?? (said || "You decide")}`).catch(() => {});
    if (last) chat.open?.session.answer(asked.request.id, asked.answers);
    else await this.askQuestion(chat);
  }

  // ── approvals ──────────────────────────────────────────────────

  /** Send an approval card to a chat; unanswered, it is denied after the timeout. */
  private async ask(chatKey: string, request: PermissionRequest, respond: (r: ApprovalResponse) => void, run?: { name: string; cwd: string }): Promise<void> {
    const [platform, chatId] = splitKey(chatKey);
    const adapter = this.adapters.get(platform);
    if (!adapter) {
      respond({ decision: "deny", feedback: "Nobody can approve this: the chat it would go to is not connected." });
      return;
    }
    // Random, so a button from before a restart can never match a new card.
    const id = randomBytes(6).toString("hex");
    const timeoutMs = this.opts.approvalTimeoutMs ?? (this.opts.config.approvalTimeout ?? 600) * 1000;
    const approval: Approval = { id, chatKey, request, respond, owner: "", ...(run ? { run: run.name } : {}) };
    this.approvals.set(id, approval);
    const where = run ? run.cwd : this.chats.get(chatKey)?.record.cwd;
    // The title and detail are shown verbatim: Markdown in a command must not hide part of it.
    const detail = request.detail ? `\n\n${verbatim(`${request.detail.slice(0, 700)}${request.detail.length > 700 ? "\n…" : ""}`)}` : "";
    const who = run ? `🔔 The run “${run.name.replace(/[*_`[\]~]/g, "")}” asks to:` : "🔐 Fry asks to:";
    const text = `${who}\n${verbatim(request.title)}${detail}${where ? `\n\nin ${shortHome(where)}` : ""}${run ? "\n\nAnswer with the buttons; /approve and /deny answer only this chat's own requests." : ""}`;
    approval.timer = setTimeout(() => void this.decide(approval, "deny", undefined, `⌛ No answer in ${formatMinutes(timeoutMs)}, so it was denied.`), timeoutMs);
    approval.timer.unref();
    try {
      approval.ref = await adapter.ask(chatId, text, [
        { text: "Allow once", data: `ap:${id}:o` },
        // A review gate is answered one action at a time.
        ...(request.gate ? [] : [{ text: "Allow for this session", data: `ap:${id}:s` }]),
        { text: "Deny", data: `ap:${id}:d` },
      ]);
    } catch (error) {
      this.log(`gateway: could not send an approval card: ${errorText(error)}`);
      await this.decide(approval, "deny", undefined, "The approval card could not be sent.");
    }
  }

  private async decide(approval: Approval, decision: ApprovalResponse["decision"], by?: string, note?: string, respond = true): Promise<void> {
    if (!this.approvals.delete(approval.id)) return;
    if (approval.timer) clearTimeout(approval.timer);
    if (respond) approval.respond({ decision, ...(note && decision === "deny" ? { feedback: note } : by && decision === "deny" ? { feedback: `${by} denied this from the chat.` } : {}) });
    const words = decision === "allow-once" ? "✓ Allowed once" : decision === "allow-session" ? "✓ Allowed for this session" : "✗ Denied";
    const text = `${note ?? `${words}${by ? ` by ${by}` : ""}`}\n${approval.request.title}`;
    const adapter = this.adapters.get(splitKey(approval.chatKey)[0]);
    if (approval.ref && adapter) await adapter.settle(approval.ref, text).catch(() => {});
  }

  // ── commands ───────────────────────────────────────────────────

  /** Returns false for an unknown command, which then goes to the session as a prompt. */
  private async command(chat: Chat, m: IncomingMessage, text: string): Promise<boolean> {
    const [rawName = "", ...rest] = text.slice(1).split(/\s+/);
    const name = rawName.replace(/@\w+$/, "").toLowerCase();
    const arg = rest.join(" ").trim();
    const say = (s: string) => chat.adapter.send(chat.chatId, s).then(() => true);
    switch (name) {
      case "start":
      case "help":
        return say(HELP);
      case "new":
        await this.closeSession(chat);
        delete chat.record.sessionId;
        this.saveRecord(chat);
        return say("Started fresh. What next?");
      case "stop":
        if (!chat.open?.session.busy) {
          const ids = chat.open?.session.stopHelpers() ?? [];
          return say(ids.length > 0 ? `Stopped ${ids.join(", ")}. What they did is kept: /helpers.` : "Nothing is running.");
        }
        {
          const unread = chat.open.session.abort();
          return unread.length > 0 ? say(`I had not read ${unread.length === 1 ? "this message" : "these messages"} yet, so ${unread.length === 1 ? "it was" : "they were"} dropped:\n\n${unread.map(verbatim).join("\n")}`) : true;
        }
      case "now": {
        if (!arg) return say("Usage: /now <message>. I read it at once; a running command goes on in the background.");
        const session = await this.session(chat);
        void session.promptNow(arg).catch((error) => void say(`⚠ ${errorText(error)}`));
        return true;
      }
      case "btw": {
        if (!arg) return say("Usage: /btw <question>. I answer on the side; the work goes on.");
        const session = await this.session(chat);
        // Not awaited: other messages of this chat need not wait for it.
        void session.aside(arg).then(say, (error) => say(`⚠ ${errorText(error)}`));
        return true;
      }
      case "pause": {
        const open = chat.open?.session;
        return say(open ? pauseWork(open) : "Nothing is running.");
      }
      case "next": {
        if (!arg) return say("Usage: /next <message>. I read it when I'm done with what I'm doing.");
        const session = await this.session(chat);
        void session.prompt(arg, { when: "next" }).catch((error) => void say(`⚠ ${errorText(error)}`));
        return true;
      }
      case "helpers": {
        const session = await this.session(chat);
        return say((await helpersCommand(session, arg)).text);
      }
      case "receipt": {
        const session = await this.session(chat);
        return say(session.receipt(arg));
      }
      case "taste": {
        if (!this.opts.access.isOwner(chat.adapter.platform, m.userId)) return say("Only the owner can change the project's rules.");
        return say(await (await this.session(chat)).tasteCommand(arg).catch(errorText));
      }
      case "night": {
        // It is about the projects on this computer, whichever chat asks.
        if (!this.opts.access.isOwner(chat.adapter.platform, m.userId)) return say("Only the owner can look at the night shift.");
        return say((await nightAnswer(this.opts.dataDir, arg)).slice(0, 12_000));
      }
      case "project": {
        const session = await this.session(chat);
        return say(session.projectCommands(arg).text);
      }
      case "status":
      case "usage": {
        const session = await this.session(chat).catch(() => undefined);
        if (!session) return say(`Folder: ${shortHome(chat.record.cwd)}\nMode: ${chat.record.mode}`);
        const stats = sessionStats(session.events());
        const ctx = session.model.contextWindow > 0 ? Math.round((session.contextTokens() / session.model.contextWindow) * 100) : 0;
        const lines =
          name === "usage"
            ? [`Tokens: ${stats.total.input} in, ${stats.total.output} out, ${stats.total.cacheRead} from cache`, `Cost: $${stats.total.cost.toFixed(4)}`, `Turns: ${stats.turns}`]
            : [...(session.busy ? [workText(session), ""] : []), `Model: ${session.model.name} (${session.model.provider}/${session.model.id})`, `Mode: ${session.mode}`, `Folder: ${shortHome(chat.record.cwd)}`, `Context: ${ctx}%`, `Cost: $${stats.total.cost.toFixed(4)}`, `Session: ${session.id.slice(-8)}`];
        return say(lines.join("\n"));
      }
      case "model": {
        if (!arg) {
          const session = chat.open?.session;
          return say(`Model: ${session ? `${session.model.name} (${session.model.provider}/${session.model.id})` : (chat.record.model ?? this.opts.defaultModel ?? "the default")}\nChange it with /model <name>, e.g. /model sonnet or /model agent/claude.`);
        }
        chat.record.model = arg;
        if (chat.open) {
          await this.closeSession(chat);
        }
        try {
          const session = await this.session(chat);
          return say(`Now using ${session.model.name}.`);
        } catch (error) {
          delete chat.record.model;
          this.saveRecord(chat);
          return say(`⚠ ${errorText(error)}`);
        }
      }
      case "mode": {
        if (!arg) return say(`Mode: ${chat.open?.session.mode ?? chat.record.mode}. Change it with /mode plan, ask, auto-edit or full.`);
        if (!PERMISSION_MODES.includes(arg as PermissionMode)) return say(`Modes are: ${PERMISSION_MODES.join(", ")}.`);
        if ((arg === "full" || arg === "auto") && !this.opts.access.isOwner(chat.adapter.platform, m.userId)) return say(`Only the owner can switch to ${arg} mode.`);
        chat.record.mode = arg as PermissionMode;
        this.saveRecord(chat);
        chat.open?.session.setMode(arg as PermissionMode);
        return say(`Mode: ${arg}.`);
      }
      case "cd": {
        if (!arg) return say(`Folder: ${shortHome(chat.record.cwd)}`);
        const target = resolve(chat.record.cwd, expandHome(arg));
        if (!this.folderAllowed(target)) {
          return say(`${shortHome(target)} is not an allowed folder. Add it to gateway.folders in config.json, or trust it with \`fry trust\` on the computer.`);
        }
        await this.closeSession(chat);
        chat.record = { ...chat.record, cwd: target };
        delete chat.record.sessionId;
        this.saveRecord(chat);
        return say(`Now working in ${shortHome(target)} (a fresh session).`);
      }
      case "memory": {
        // Memory is the owner's: it is loaded into every session.
        if (!this.opts.access.isOwner(chat.adapter.platform, m.userId)) return say("Only the owner can see or change memory.");
        const memory = this.opts.memory?.(chat.record.cwd);
        if (!memory) return say("Memory is not available.");
        const parts = (["user", "memory", "project"] as const).flatMap((t) => {
          const entries = memory.entries(t);
          return entries.length > 0 ? [`${t === "user" ? "About you" : t === "memory" ? "Notes" : "This project"}:\n${entries.map((e) => `• ${e}`).join("\n")}`] : [];
        });
        return say(parts.length > 0 ? parts.join("\n\n") : "Nothing saved yet. Tell me to remember something.");
      }
      case "remember": {
        if (!this.opts.access.isOwner(chat.adapter.platform, m.userId)) return say("Only the owner can see or change memory.");
        const memory = this.opts.memory?.(chat.record.cwd);
        if (!memory) return say("Memory is not available.");
        if (!arg) return say("Usage: /remember <something to keep>, e.g. /remember My sister Meera lives in Pune");
        try {
          memory.add("memory", arg);
          return say(`Saved. New sessions will know: ${arg}`);
        } catch (error) {
          return say(`Not saved: ${errorText(error)}`);
        }
      }
      case "jobs": {
        const mine = this.opts.jobs.list().filter((j) => j.deliver !== "local" && j.deliver.platform === chat.adapter.platform && j.deliver.chatId === chat.chatId);
        if (rest[0] === "rm" || rest[0] === "remove") {
          const id = rest[1];
          const job = id ? mine.find((j) => j.id === id || j.id.endsWith(id) || j.name === rest.slice(1).join(" ")) : undefined;
          if (!job) return say("No job of this chat matches that. /jobs lists them.");
          this.opts.jobs.remove(job.id);
          return say(`Removed “${job.name}”.`);
        }
        if (mine.length === 0) return say("No scheduled jobs for this chat. Ask me to schedule one, e.g. “every weekday at 9am, summarise my calendar”.");
        return say(mine.map((j) => `${j.id.slice(-4)} · ${j.name} · ${j.when}${j.enabled ? "" : " (paused)"}`).join("\n"));
      }
      case "approve":
      case "deny": {
        // Only this chat's own session's requests; a run's card is answered with its buttons.
        const open = [...this.approvals.values()].filter((a) => a.chatKey === chat.key && !a.run);
        if (open.length === 0) return say("Nothing is waiting for approval.");
        await this.decide(open[0]!, name === "approve" ? "allow-once" : "deny", m.userName);
        return true;
      }
      case "live": {
        // The owner's own computer screen: only the owner, only in their private chat.
        if (!this.opts.live) return say("Live control is not available on this computer.");
        if (!this.opts.access.isOwner(chat.adapter.platform, m.userId) || chat.chatId !== m.userId) return say("Only the owner can use live control, in their private chat with me.");
        if (this.liveChat && this.liveChat !== chat.key && this.live?.running()) return say("Live control is on for another chat. /live stop there first.");
        const live = (this.live ??= this.opts.live((t) => void chat.adapter.send(chat.chatId, t).catch(() => {})));
        let session: Session;
        try {
          session = await this.session(chat);
        } catch (error) {
          return say(`⚠ ${errorText(error)}`);
        }
        try {
          const out = await live.command(arg || "status", session);
          this.liveChat = live.running() ? chat.key : undefined;
          return say(out.text);
        } catch (error) {
          return say(`⚠ ${errorText(error)}`);
        }
      }
      case "here": {
        if (!this.opts.access.isOwner(chat.adapter.platform, m.userId)) return say("Only the owner can bring sessions here.");
        const row = this.opts.elsewhere?.(chat.open?.session.id);
        if (!row) return say("There is no session in another place.");
        if (!this.folderAllowed(row.cwd)) return say(`That session is in ${shortHome(row.cwd)}, which is not an allowed folder. Send it from there with /phone, or trust the folder with \`fry trust\` on the computer.`);
        await this.moveHere(chat, row);
        return true;
      }
      case "resume": {
        // A session holds everything said in it, so only the owner may open one by id, only by
        // its full id or its last 8 characters, and only in a folder /cd could switch to.
        if (!this.opts.access.isOwner(chat.adapter.platform, m.userId)) return say("Only the owner can resume sessions.");
        if (!arg) return say("Usage: /resume <session id>");
        if (!/^[a-z0-9_]{8,}$/i.test(arg)) return say("Give the session's id, or at least its last 8 characters.");
        const row = this.opts.host.findSession(arg);
        if (!row || !(row.id === arg || row.id.endsWith(arg))) return say(`No session matches ${arg}.`);
        if (!this.folderAllowed(row.cwd)) return say(`That session ran in ${shortHome(row.cwd)}, which is not an allowed folder. Add it to gateway.folders, or trust it with \`fry trust\` on the computer.`);
        await this.closeSession(chat);
        chat.record = { ...chat.record, sessionId: row.id, cwd: row.cwd };
        this.saveRecord(chat);
        try {
          await this.session(chat);
          return say(`Continuing “${row.title ?? row.id.slice(-8)}” in ${shortHome(row.cwd)}.`);
        } catch (error) {
          return say(`⚠ ${errorText(error)}`);
        }
      }
      default:
        return false;
    }
  }

  // ── runs: scheduled jobs and webhooks ─────────────────────────

  /** Send text to a chat, or show it on this computer. */
  async deliver(to: Delivery, title: string, text: string): Promise<void> {
    if (to !== "local") {
      const adapter = this.adapters.get(to.platform);
      if (adapter) {
        await adapter.send(to.chatId, `${title}\n\n${text}`);
        return;
      }
      this.log(`gateway: ${to.platform} is not connected; showing "${title}" here instead`);
    }
    this.opts.notify?.(title, text.slice(0, 300));
    this.log(`${title}\n${text}`);
  }

  /** Run a job or webhook in a fresh session and deliver the result (Phase 5 §7.3). */
  async run(task: RunTask): Promise<RunOutcome> {
    const chatKey = task.deliver === "local" ? undefined : `${task.deliver.platform}:${task.deliver.chatId}`;
    const approve = (request: PermissionRequest, respond: (r: ApprovalResponse) => void) => {
      if (!chatKey) respond({ decision: "deny", feedback: "This run is unattended and delivers to this computer: nobody can approve calls. Use a mode or an allow rule that covers them." });
      else void this.ask(chatKey, request, respond, { name: task.name, cwd: task.cwd });
    };
    try {
      const { text, sessionId, cost } = task.routine ? await this.runRoutine(task, approve) : task.workflow ? await this.runWorkflow(task, approve) : await this.runPrompt(task, approve);
      if (task.silent && (isSilent(text) || task.routine)) return { status: "silent", ...(sessionId ? { sessionId } : {}), cost, text };
      await this.deliver(task.deliver, task.heading, text || "(no reply)");
      return { status: "delivered", ...(sessionId ? { sessionId } : {}), cost, text };
    } catch (error) {
      const message = errorText(error);
      await this.deliver(task.deliver, `⚠ ${task.heading.replace(/^\S+\s/, "")} failed`, message).catch(() => {});
      return { status: "failed", cost: 0, text: message };
    }
  }

  /** The user's own routine: no model, and only its risky steps are asked about. */
  private async runRoutine(task: RunTask, approve: (request: PermissionRequest, respond: (r: ApprovalResponse) => void) => void): Promise<{ text: string; sessionId: string; cost: number }> {
    if (!this.opts.routine) throw new Error("Routines are not available here.");
    if (this.live?.running()) throw new Error("Fry is using the screen for a chat. /live stop there first.");
    let n = 0;
    const out = await this.opts.routine({ ...task.routine!, ask: routineAsk(approve, task.name, () => `routine-${this.now()}-${++n}`) });
    if (!out.ok) throw new Error(out.text);
    return { text: out.text, sessionId: "", cost: 0 };
  }

  private async runPrompt(task: RunTask, approve: (request: PermissionRequest, respond: (r: ApprovalResponse) => void) => void): Promise<{ text: string; sessionId: string; cost: number }> {
    const open = await this.opts.host.open({
      cwd: task.cwd,
      ...(task.model ?? this.opts.defaultModel ? { model: task.model ?? this.opts.defaultModel } : {}),
      mode: task.mode,
      budget: task.budget,
      systemPromptAppend: RUN_NOTE,
      // A run reads webhook bodies and web pages nobody watches: memory writes are asked.
      services: { memoryWrites: "ask" },
    });
    const session = open.session;
    let reply = "";
    let error: string | undefined;
    let reason = "done";
    let cost = 0;
    const off = session.subscribe((e) => {
      if (e.type === "permission.requested") approve(e.request, (r) => session.respond(e.request.callId, r));
      else if (e.type === "assistant.message") {
        cost += e.usage.cost;
        const text = e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
        if (text) reply = text;
        if (e.error) error = e.error;
      } else if (e.type === "turn.ended") reason = e.reason;
    });
    try {
      await session.prompt(`${task.note}\n\n${task.prompt ?? ""}`);
    } finally {
      off();
      await open.dispose();
    }
    if (reason === "error") throw new Error(error ?? "The run failed.");
    if (reason === "budget") reply = `${reply}\n\n(Stopped at the run's budget.)`.trim();
    return { text: reply, sessionId: session.id, cost };
  }

  private async runWorkflow(task: RunTask, approve: (request: PermissionRequest, respond: (r: ApprovalResponse) => void) => void): Promise<{ text: string; sessionId: string; cost: number }> {
    const prepared = await this.opts.host.workflow?.(task.cwd);
    if (!prepared) throw new Error("Workflows are not available here.");
    if (this.opts.routine && !prepared.context.live) prepared.context.live = routineHost(this.opts.routine);
    try {
      const def = await loadWorkflow(task.workflow!.name, { cwd: task.cwd, configDir: prepared.context.configDir, trusted: prepared.context.trusted });
      const model = task.model ? (prepared.context.resolveModel?.(task.model) ?? prepared.model) : prepared.model;
      const run = startWorkflow(def, workflowHost(prepared.context, model, task.mode), { inputs: task.workflow!.inputs });
      const off = run.subscribe((e) => {
        if (e.type === "permission.requested") approve(e.request, (r) => run.respond(e.request.callId, r));
      });
      try {
        const result = await run.done;
        if (result.status !== "done") throw new Error(`Workflow ${def.name} ${result.status}${result.error ? `: ${result.error}` : ""}`);
        const text = typeof result.output === "string" ? result.output : result.output === undefined ? "" : JSON.stringify(result.output, null, 2);
        return { text, sessionId: run.id, cost: result.cost };
      } finally {
        off();
      }
    } finally {
      await prepared.dispose();
    }
  }

  /** A job as a run. */
  static jobTask(job: Job, now: number): RunTask {
    return {
      name: job.name,
      ...(job.prompt ? { prompt: job.prompt } : {}),
      ...(job.workflow ? { workflow: job.workflow } : {}),
      ...(job.routine ? { routine: job.routine } : {}),
      cwd: job.cwd,
      ...(job.model ? { model: job.model } : {}),
      mode: job.mode,
      budget: { usd: job.budget.usd, tokens: job.budget.tokens },
      deliver: job.deliver,
      silent: job.silent,
      note: scheduledNoteFor(job, now),
      heading: `⏰ ${job.name}`,
    };
  }
}

// ── helpers ──────────────────────────────────────────────────────

/** A routine's risky step as an approval in the chat. */
function routineAsk(approve: (request: PermissionRequest, respond: (r: ApprovalResponse) => void) => void, name: string, id: () => string): (why: string) => Promise<boolean> {
  return (why) => new Promise((done) => approve({ callId: id(), tool: "live_routine", title: `${name}: ${why}`, suggestedRule: "live_routine", gate: "a step of your routine" }, (r) => done(r.decision !== "deny")));
}

function scheduledNoteFor(job: Job, now: number): string {
  const note = scheduledNote(job, now);
  return job.kind === "brief" && !job.prompt ? `${note}\n\n${BRIEF_PROMPT}` : note;
}

/** A tool call in one short line, for the progress message. */
export function toolLabel(call: ToolCallPart): string {
  const a = call.args as Record<string, unknown>;
  const s = (v: unknown, n = 60) => {
    const t = String(v ?? "").replace(/\s+/g, " ").trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  switch (call.name) {
    case "bash":
      return `bash ${s(a.command)}`;
    case "read":
    case "write":
    case "edit": {
      const paths = editedPaths(a);
      return `${call.name} ${s(paths.length > 1 ? `${paths.length} files: ${paths.join(", ")}` : paths[0])}`;
    }
    case "grep":
      return `grep "${s(a.pattern, 40)}"`;
    case "glob":
      return `glob ${s(a.pattern, 40)}`;
    case "web_fetch":
      return `fetch ${s(a.url)}`;
    case "memory":
      return a.action === "read" ? `memory: read ${s(a.name)}` : `memory: ${s(a.action)} “${s(a.text ?? a.old, 50)}”`;
    case "schedule":
      return `schedule: ${s(a.action)}${a.when ? ` ${s(a.when, 40)}` : ""}`;
    case "task":
      return `subagent: ${s(a.description, 50)}`;
    case "todo":
      return "update todos";
    default:
      return call.name;
  }
}

function splitKey(key: string): [string, string] {
  const at = key.indexOf(":");
  return [key.slice(0, at), key.slice(at + 1)];
}

function formatMinutes(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
  const m = Math.round(ms / 60_000);
  return `${m} minute${m === 1 ? "" : "s"}`;
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

function shortHome(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + sep) ? `~/${path.slice(home.length + 1)}` : path;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}
