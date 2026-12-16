/**
 * A fake Telegram Bot API server for tests: getMe, getUpdates (long polling), sendMessage,
 * editMessageText, editMessageReplyMarkup, sendChatAction and answerCallbackQuery, on 127.0.0.1.
 * It checks HTML like Telegram does (allowed tags, balanced, entities), so formatting bugs show up
 * as "can't parse entities" errors.
 *
 *   const tg = await startFakeTelegram();
 *   const adapter = new TelegramAdapter({ token: tg.token, apiBase: tg.apiBase });
 *   tg.userSays("hello");
 *   await tg.waitFor(() => tg.sent.length > 0);
 *   await tg.close();
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeButton {
  text: string;
  data: string;
}

/** A message the bot sent, as it stands now (edits update it). */
export interface FakeSentMessage {
  chatId: string;
  messageId: number;
  /** What the user sees: HTML tags stripped and entities decoded. */
  text: string;
  /** The raw text as sent, when parse_mode was HTML. */
  html?: string;
  parseMode?: string;
  /** Inline buttons, flattened; undefined when there are none. */
  buttons?: FakeButton[];
  /** Inline buttons, row by row. */
  keyboard?: FakeButton[][];
}

export interface FakeEdit {
  chatId: string;
  messageId: number;
  /** What the user sees after the edit. */
  text: string;
  html?: string;
}

/** Who a queued update comes from. Defaults: id 1001, first name "Tester", a private chat with chat id = user id. */
export interface FakeUser {
  id?: number;
  firstName?: string;
  lastName?: string;
  username?: string;
  chatId?: number;
  /** "private", "group", "supergroup" or "channel"; default "private" when chatId is the user's id, else "group". */
  chatType?: string;
}

export interface FakeTelegram {
  /** Pass to the adapter's `apiBase`. */
  readonly apiBase: string;
  readonly token: string;
  /** The bot as getMe reports it. */
  readonly bot: { id: number; username: string; firstName: string };
  /** Each bot message, in send order, kept up to date by edits. */
  readonly sent: FakeSentMessage[];
  /** Every successful edit, in order. */
  readonly edits: FakeEdit[];
  /** Chat actions ("typing"), in order. */
  readonly actions: string[];
  /** Answered callback query ids, in order. */
  readonly answered: string[];
  /** Every API request with the right token, in order (including failed ones). */
  readonly calls: { method: string; body: Record<string, unknown> }[];
  /** getUpdates requests being held right now. */
  readonly heldPolls: number;
  /** Queues a text message from a user. Returns the message id. */
  userSays(text: string, from?: FakeUser): number;
  /** Queues a press of a button under bot message `messageId`. Returns the callback query id. */
  press(messageId: number, data: string, from?: FakeUser): string;
  /** Queues a raw update (update_id is filled in). Returns the update id. */
  queueUpdate(update: Record<string, unknown>): number;
  /** Polls `predicate` every 10 ms; rejects after `timeoutMs` (default 2000) listing what was sent. */
  waitFor(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  /** The next call to `method` answers `status` with `{ ok: false, error_code: status, ...body }`. Queued per method. */
  failNext(method: string, status: number, body: object): void;
  close(): Promise<void>;
}

const ALLOWED_TAGS = new Set(["b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "a", "code", "pre", "blockquote", "tg-spoiler", "span", "tg-emoji"]);

/** Parses Telegram HTML into visible text, or says why Telegram would reject it. */
export function parseTelegramHtml(html: string): { text: string } | { error: string } {
  const stack: string[] = [];
  let text = "";
  let i = 0;
  while (i < html.length) {
    const ch = html[i]!;
    if (ch === "<") {
      const m = /^<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*>/.exec(html.slice(i));
      if (!m) return { error: `Bad Request: can't parse entities: Unexpected character "<" at byte offset ${i}` };
      const name = m[2]!.toLowerCase();
      if (!ALLOWED_TAGS.has(name)) return { error: `Bad Request: can't parse entities: Unsupported start tag "${name}" at byte offset ${i}` };
      if (m[1]) {
        const open = stack.pop();
        if (open !== name) return { error: `Bad Request: can't parse entities: Unmatched end tag at byte offset ${i}, expected "</${open ?? ""}>", found "</${name}>"` };
      } else {
        stack.push(name);
      }
      i += m[0].length;
      continue;
    }
    if (ch === "&") {
      const m = /^&(lt|gt|amp|quot|#\d+|#x[0-9a-fA-F]+);/.exec(html.slice(i));
      if (!m) return { error: `Bad Request: can't parse entities: Character entity expected at byte offset ${i}` };
      const name = m[1]!;
      text +=
        name === "lt"
          ? "<"
          : name === "gt"
            ? ">"
            : name === "amp"
              ? "&"
              : name === "quot"
                ? '"'
                : String.fromCodePoint(name[1] === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1)));
      i += m[0].length;
      continue;
    }
    text += ch;
    i++;
  }
  if (stack.length) return { error: `Bad Request: can't parse entities: Can't find end tag corresponding to start tag "${stack.at(-1)}"` };
  return { text };
}

type Body = Record<string, unknown>;
interface Reply {
  status: number;
  body: Body;
}
interface HeldPoll {
  offset: number;
  finish(updates: Body[]): void;
}

const ok = (result: unknown): Reply => ({ status: 200, body: { ok: true, result } });
const fail = (status: number, description: string): Reply => ({ status, body: { ok: false, error_code: status, description } });

function readKeyboard(markup: unknown): FakeButton[][] | undefined {
  const rows = (markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard;
  if (!Array.isArray(rows)) return undefined;
  const keyboard = rows.map((row: unknown) =>
    (Array.isArray(row) ? row : []).map((b: { text?: unknown; callback_data?: unknown }) => ({ text: String(b.text ?? ""), data: String(b.callback_data ?? "") })),
  );
  return keyboard.some((r) => r.length) ? keyboard : undefined;
}

class FakeTelegramServer implements FakeTelegram {
  apiBase = "";
  readonly bot = { id: 7_000_001, username: "fry_test_bot", firstName: "Fry Test" };
  readonly sent: FakeSentMessage[] = [];
  readonly edits: FakeEdit[] = [];
  readonly actions: string[] = [];
  readonly answered: string[] = [];
  readonly calls: { method: string; body: Body }[] = [];

  private readonly server = createServer((req, res) => void this.handle(req, res));
  private readonly queue: Body[] = [];
  private readonly held = new Set<HeldPoll>();
  private readonly failures = new Map<string, Reply[]>();
  private nextUpdateId = 1;
  private nextMessageId = 1;
  private nextCallbackId = 1;
  private closed = false;

  constructor(readonly token: string) {}

  get heldPolls(): number {
    return this.held.size;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = this.server.address() as AddressInfo;
    this.apiBase = `http://127.0.0.1:${port}`;
  }

  // ── test controls ──

  userSays(text: string, from: FakeUser = {}): number {
    const messageId = this.nextMessageId++;
    const { user, chat } = this.who(from);
    this.queueUpdate({ message: { message_id: messageId, from: user, chat, date: Math.floor(Date.now() / 1000), text } });
    return messageId;
  }

  press(messageId: number, data: string, from: FakeUser = {}): string {
    const message = this.sent.find((m) => m.messageId === messageId);
    if (!message) throw new Error(`fake-telegram: press(${messageId}): the bot sent no message with that id`);
    const id = `cb${this.nextCallbackId++}`;
    const { user, chat } = this.who({ chatId: Number(message.chatId), ...from });
    this.queueUpdate({
      callback_query: { id, from: user, message: { message_id: messageId, chat, date: Math.floor(Date.now() / 1000), text: message.text }, chat_instance: "1", data },
    });
    return id;
  }

  queueUpdate(update: Body): number {
    const id = this.nextUpdateId++;
    this.queue.push({ ...update, update_id: id });
    for (const poll of [...this.held]) {
      const ready = this.queue.filter((u) => (u.update_id as number) >= poll.offset);
      if (ready.length) poll.finish(ready);
    }
    return id;
  }

  waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const check = () => {
        let passed = false;
        try {
          passed = predicate();
        } catch {
          passed = false;
        }
        if (passed) return resolve();
        if (Date.now() - started >= timeoutMs) {
          return reject(new Error(`fake-telegram: waitFor timed out after ${timeoutMs} ms. Sent so far:\n${JSON.stringify(this.sent, null, 2)}`));
        }
        setTimeout(check, 10);
      };
      check();
    });
  }

  failNext(method: string, status: number, body: object): void {
    const list = this.failures.get(method) ?? [];
    list.push({ status, body: { ok: false, error_code: status, ...body } });
    this.failures.set(method, list);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const poll of [...this.held]) poll.finish([]);
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  // ── plumbing ──

  private who(from: FakeUser): { user: Body; chat: Body } {
    const id = from.id ?? 1001;
    const firstName = from.firstName ?? "Tester";
    const chatId = from.chatId ?? id;
    const type = from.chatType ?? (chatId === id ? "private" : "group");
    const user: Body = { id, is_bot: false, first_name: firstName };
    if (from.lastName) user.last_name = from.lastName;
    if (from.username) user.username = from.username;
    const chat: Body = type === "private" ? { id: chatId, type, first_name: firstName } : { id: chatId, type, title: "Test group" };
    return { user, chat };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const send = (reply: Reply) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    };
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(req.url ?? "/", "http://x").pathname);
    if (!m) return send(fail(404, "Not Found"));
    if (m[1] !== this.token) return send(fail(401, "Unauthorized"));
    const method = m[2]!;
    let body: Body = {};
    try {
      const raw = Buffer.concat(chunks).toString("utf8");
      body = raw ? (JSON.parse(raw) as Body) : {};
    } catch {
      return send(fail(400, "Bad Request: invalid JSON"));
    }
    this.calls.push({ method, body });
    const failure = this.failures.get(method)?.shift();
    if (failure) return send(failure);
    if (method === "getUpdates") return this.getUpdates(body, res, send);
    send(this.answer(method, body));
  }

  private getUpdates(body: Body, res: ServerResponse, send: (r: Reply) => void): void {
    const offset = Number(body.offset ?? 0);
    if (offset > 0) {
      // Updates below the offset are confirmed and forgotten, as on Telegram.
      for (let i = this.queue.length - 1; i >= 0; i--) if ((this.queue[i]!.update_id as number) < offset) this.queue.splice(i, 1);
    }
    const ready = this.queue.filter((u) => (u.update_id as number) >= offset);
    const timeout = Number(body.timeout ?? 0);
    if (ready.length || timeout <= 0 || this.closed) return send(ok(ready));
    const poll: HeldPoll = {
      offset,
      finish: (updates) => {
        clearTimeout(timer);
        this.held.delete(poll);
        send(ok(updates));
      },
    };
    const timer = setTimeout(() => poll.finish([]), timeout * 1000);
    this.held.add(poll);
    res.on("close", () => {
      clearTimeout(timer);
      this.held.delete(poll);
    });
  }

  private answer(method: string, body: Body): Reply {
    switch (method) {
      case "getMe":
        return ok({ id: this.bot.id, is_bot: true, first_name: this.bot.firstName, username: this.bot.username });
      case "sendMessage": {
        const shown = this.shownText(body);
        if ("error" in shown) return fail(400, shown.error);
        const chatId = String(body.chat_id);
        const keyboard = readKeyboard(body.reply_markup);
        const message: FakeSentMessage = { chatId, messageId: this.nextMessageId++, text: shown.text };
        if (body.parse_mode) message.parseMode = String(body.parse_mode);
        if (body.parse_mode === "HTML") message.html = String(body.text);
        if (keyboard) {
          message.keyboard = keyboard;
          message.buttons = keyboard.flat();
        }
        this.sent.push(message);
        return ok(this.apiMessage(message));
      }
      case "editMessageText": {
        const message = this.sent.find((s) => s.chatId === String(body.chat_id) && s.messageId === Number(body.message_id));
        if (!message) return fail(400, "Bad Request: message to edit not found");
        const shown = this.shownText(body);
        if ("error" in shown) return fail(400, shown.error);
        // Editing without reply_markup removes the inline keyboard, as on Telegram.
        const keyboard = readKeyboard(body.reply_markup);
        const raw = String(body.text ?? "");
        const sameText = (message.html ?? message.text) === raw && message.parseMode === (body.parse_mode ? String(body.parse_mode) : undefined);
        if (sameText && JSON.stringify(message.keyboard) === JSON.stringify(keyboard)) {
          return fail(
            400,
            "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
          );
        }
        message.text = shown.text;
        if (body.parse_mode) message.parseMode = String(body.parse_mode);
        else delete message.parseMode;
        if (body.parse_mode === "HTML") message.html = raw;
        else delete message.html;
        if (keyboard) {
          message.keyboard = keyboard;
          message.buttons = keyboard.flat();
        } else {
          delete message.keyboard;
          delete message.buttons;
        }
        const edit: FakeEdit = { chatId: message.chatId, messageId: message.messageId, text: message.text };
        if (message.html !== undefined) edit.html = message.html;
        this.edits.push(edit);
        return ok(this.apiMessage(message));
      }
      case "editMessageReplyMarkup": {
        const message = this.sent.find((s) => s.chatId === String(body.chat_id) && s.messageId === Number(body.message_id));
        if (!message) return fail(400, "Bad Request: message to edit not found");
        const keyboard = readKeyboard(body.reply_markup);
        if (keyboard) {
          message.keyboard = keyboard;
          message.buttons = keyboard.flat();
        } else {
          delete message.keyboard;
          delete message.buttons;
        }
        return ok(this.apiMessage(message));
      }
      case "sendChatAction":
        this.actions.push(String(body.action));
        return ok(true);
      case "answerCallbackQuery":
        this.answered.push(String(body.callback_query_id));
        return ok(true);
      default:
        return fail(404, "Not Found");
    }
  }

  private shownText(body: Body): { text: string } | { error: string } {
    const raw = typeof body.text === "string" ? body.text : "";
    const parsed = body.parse_mode === "HTML" ? parseTelegramHtml(raw) : { text: raw };
    if ("error" in parsed) return parsed;
    if (!parsed.text.trim()) return { error: "Bad Request: message text is empty" };
    if (parsed.text.length > 4096) return { error: "Bad Request: message is too long" };
    return parsed;
  }

  private apiMessage(message: FakeSentMessage): Body {
    const chatId = Number(message.chatId);
    return {
      message_id: message.messageId,
      from: { id: this.bot.id, is_bot: true, first_name: this.bot.firstName, username: this.bot.username },
      chat: { id: Number.isFinite(chatId) ? chatId : message.chatId, type: "private" },
      date: Math.floor(Date.now() / 1000),
      text: message.text,
    };
  }
}

/** Starts a fake Bot API server on 127.0.0.1 and a free port. */
export async function startFakeTelegram(opts: { token?: string } = {}): Promise<FakeTelegram> {
  const fake = new FakeTelegramServer(opts.token ?? "123456:TEST-token_abcdefghijklmnop");
  await fake.listen();
  return fake;
}
