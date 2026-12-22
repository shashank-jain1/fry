/**
 * The Telegram adapter (Phase 5 §5.3): the Bot API over `fetch`, no SDK. Updates arrive by
 * `getUpdates` long polling, so no public URL is needed. The token is never put in an error.
 */

import { type TelegramChunk, toTelegramChunks } from "./markdown.js";
import type { AdapterEvents, Button, ChatAdapter, MessageRef } from "./types.js";

type Fetch = typeof fetch;
type Sleep = (ms: number) => Promise<void>;

const DEFAULT_API_BASE = "https://api.telegram.org";
const MESSAGE_CHARS = 4096;
const MAX_TRIES = 3;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;
const CONFLICT_RETRY_MS = 30_000;

// ── Bot API shapes (only the fields Fry reads) ──────────────────

interface TgUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TgChat {
  id: number;
  type: string;
}

interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  text?: string;
  caption?: string;
}

interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

interface TgResponse {
  ok: boolean;
  result?: unknown;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

// ── errors ──────────────────────────────────────────────────────

export class TelegramError extends Error {
  /** Telegram's error code (or the HTTP status); undefined for network errors. */
  code?: number;
  /** Seconds to wait, from a 429 reply. */
  retryAfter?: number;

  constructor(message: string, opts: { code?: number; retryAfter?: number } = {}) {
    super(message);
    this.name = "TelegramError";
    if (opts.code !== undefined) this.code = opts.code;
    if (opts.retryAfter !== undefined) this.retryAfter = opts.retryAfter;
  }
}

function redact(token: string, text: string): string {
  let out = token ? text.split(token).join("***") : text;
  out = out.replace(/bot\d+:[\w-]+/g, "bot***");
  return out;
}

function isParseError(err: unknown): boolean {
  return err instanceof TelegramError && err.code === 400 && /can't parse entities|unsupported start tag|can't find end tag|unexpected end tag/i.test(err.message);
}

function isNotModified(err: unknown): boolean {
  return err instanceof TelegramError && err.code === 400 && /message is not modified/i.test(err.message);
}

// ── the low-level call ──────────────────────────────────────────

interface ApiConfig {
  token: string;
  apiBase: string;
  fetch: Fetch;
  sleep: Sleep;
}

interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleepUnlessAborted(sleep: Sleep, ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void sleep(ms).then(done, done);
  });
}

async function request(cfg: ApiConfig, method: string, body: object, opts: CallOptions): Promise<{ status: number; data: TgResponse }> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) controller.abort();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    let status: number;
    let raw: string;
    try {
      const res = await cfg.fetch(`${cfg.apiBase.replace(/\/+$/, "")}/bot${cfg.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      status = res.status;
      raw = await res.text();
    } catch (err) {
      if (opts.signal?.aborted) throw new TelegramError(`Telegram ${method} was cancelled`);
      const why = timedOut ? "timed out" : err instanceof Error ? describeNetworkError(err) : String(err);
      throw new TelegramError(redact(cfg.token, `Telegram ${method} failed: ${why}`));
    }
    try {
      return { status, data: JSON.parse(raw) as TgResponse };
    } catch {
      throw new TelegramError(`Telegram ${method} failed: HTTP ${status}`, { code: status });
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

function describeNetworkError(err: Error): string {
  const cause = err.cause instanceof Error ? err.cause.message : undefined;
  return cause ? `${err.message} (${cause})` : err.message;
}

/** One Bot API call. A 429 is retried after its `retry_after`, up to three tries in all. */
async function callApi<T>(cfg: ApiConfig, method: string, body: object, opts: CallOptions = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const { status, data } = await request(cfg, method, body, opts);
    if (data.ok) return data.result as T;
    const code = data.error_code ?? status;
    const retryAfter = data.parameters?.retry_after;
    if (code === 429 && retryAfter !== undefined && attempt < MAX_TRIES && !opts.signal?.aborted) {
      await sleepUnlessAborted(cfg.sleep, retryAfter * 1000, opts.signal);
      if (!opts.signal?.aborted) continue;
    }
    const description = data.description ?? `HTTP ${status}`;
    throw new TelegramError(redact(cfg.token, `Telegram ${method} failed: ${description}`), { code, ...(retryAfter !== undefined ? { retryAfter } : {}) });
  }
}

/** Checks a token: the bot's id, username and name. Throws with Telegram's description on a bad token. */
export async function telegramGetMe(token: string, opts: { apiBase?: string; fetch?: Fetch } = {}): Promise<{ id: number; username: string; firstName: string }> {
  const cfg: ApiConfig = { token, apiBase: opts.apiBase ?? DEFAULT_API_BASE, fetch: opts.fetch ?? fetch, sleep: defaultSleep };
  const me = await callApi<{ id: number; username?: string; first_name?: string }>(cfg, "getMe", {});
  return { id: me.id, username: me.username ?? "", firstName: me.first_name ?? "" };
}

// ── the adapter ─────────────────────────────────────────────────

function displayName(user: TgUser): string {
  const full = [user.first_name, user.last_name].filter((s) => s?.trim()).join(" ");
  return full || user.username || String(user.id);
}

function keyboard(buttons: Button[]): { text: string; callback_data: string }[][] {
  const keys = buttons.map((b) => ({ text: b.text, callback_data: b.data }));
  if (keys.length === 0) return [];
  if (keys.length <= 3) return [keys];
  const rows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < keys.length; i += 2) rows.push(keys.slice(i, i + 2));
  return rows;
}

const EMPTY_TEXT = "(empty message)";

export interface TelegramAdapterOptions {
  token: string;
  /** Default https://api.telegram.org. */
  apiBase?: string;
  /** Long-poll timeout in seconds. Default 30. */
  pollTimeoutSec?: number;
  fetch?: Fetch;
  /** Accepted for symmetry with the other adapters and tests; not used yet. */
  now?: () => number;
  sleep?: Sleep;
}

export class TelegramAdapter implements ChatAdapter {
  readonly platform = "telegram";
  readonly limits = { messageChars: MESSAGE_CHARS, minEditMs: 1500 };

  private readonly cfg: ApiConfig;
  private readonly pollTimeoutSec: number;
  private offset: number | undefined;
  private running = false;
  private stopper: AbortController | undefined;
  private loopDone: Promise<void> | undefined;

  constructor(opts: TelegramAdapterOptions) {
    this.cfg = { token: opts.token, apiBase: opts.apiBase ?? DEFAULT_API_BASE, fetch: opts.fetch ?? fetch, sleep: opts.sleep ?? defaultSleep };
    this.pollTimeoutSec = opts.pollTimeoutSec ?? 30;
  }

  private call<T>(method: string, body: object, opts?: CallOptions): Promise<T> {
    return callApi<T>(this.cfg, method, body, opts);
  }

  async start(events: AdapterEvents): Promise<void> {
    if (this.running) throw new Error("The Telegram adapter is already running");
    await this.call("getMe", {});
    this.running = true;
    const stopper = new AbortController();
    this.stopper = stopper;
    this.loopDone = this.poll(events, stopper.signal);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.stopper?.abort();
    await this.loopDone;
    this.running = false;
    this.stopper = undefined;
    this.loopDone = undefined;
  }

  private async poll(events: AdapterEvents, signal: AbortSignal): Promise<void> {
    let backoff = 0;
    const report = (err: unknown) => {
      try {
        events.error?.(err instanceof Error ? err : new Error(String(err)));
      } catch {
        // A failing error handler must not end the loop.
      }
    };
    while (!signal.aborted) {
      let updates: TgUpdate[];
      try {
        updates = await this.call<TgUpdate[]>(
          "getUpdates",
          { offset: this.offset, timeout: this.pollTimeoutSec, allowed_updates: ["message", "callback_query"] },
          { signal, timeoutMs: (this.pollTimeoutSec + 15) * 1000 },
        );
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof TelegramError && err.code === 409) {
          report(
            new TelegramError(
              "Telegram says another program is already reading this bot's updates (409 conflict). Stop the other gateway or remove its webhook; retrying in 30 s.",
              { code: 409 },
            ),
          );
          await sleepUnlessAborted(this.cfg.sleep, CONFLICT_RETRY_MS, signal);
          continue;
        }
        backoff = backoff ? Math.min(backoff * 2, MAX_BACKOFF_MS) : 1000;
        report(err);
        await sleepUnlessAborted(this.cfg.sleep, backoff, signal);
        continue;
      }
      backoff = 0;
      for (const update of updates) {
        this.offset = Math.max(this.offset ?? 0, update.update_id + 1);
        if (signal.aborted) break;
        try {
          this.dispatch(update, events, report);
        } catch (err) {
          report(err);
        }
      }
    }
  }

  private dispatch(update: TgUpdate, events: AdapterEvents, report: (err: unknown) => void): void {
    const m = update.message;
    if (m) {
      const text = m.text ?? m.caption;
      if (text === undefined || !m.from) return;
      events.message({ chatId: String(m.chat.id), userId: String(m.from.id), userName: displayName(m.from), text, private: m.chat.type === "private" });
      return;
    }
    const q = update.callback_query;
    if (q) {
      // Always answer, so the button's spinner stops, even for presses Fry ignores.
      this.call("answerCallbackQuery", { callback_query_id: q.id }).catch(report);
      if (!q.message || q.data === undefined) return;
      const chatId = String(q.message.chat.id);
      events.button({
        chatId,
        userId: String(q.from.id),
        userName: displayName(q.from),
        ref: { chatId, messageId: String(q.message.message_id) },
        data: q.data,
      });
    }
  }

  // ── sending ──

  private chunks(text: string): TelegramChunk[] {
    const chunks = toTelegramChunks(text, MESSAGE_CHARS);
    return chunks.length ? chunks : [{ html: EMPTY_TEXT, plain: EMPTY_TEXT }];
  }

  /** The text cut to one message, with "…" when something was cut off. */
  private cut(text: string): TelegramChunk {
    const chunks = toTelegramChunks(text, MESSAGE_CHARS - 2);
    const first = chunks[0];
    if (!first) return { html: EMPTY_TEXT, plain: EMPTY_TEXT };
    return chunks.length > 1 ? { html: `${first.html}\n…`, plain: `${first.plain}\n…` } : first;
  }

  private async sendChunk(chatId: string, chunk: TelegramChunk, extra: object = {}): Promise<MessageRef> {
    const base = { chat_id: chatId, link_preview_options: { is_disabled: true }, ...extra };
    let sent: TgMessage;
    try {
      sent = await this.call<TgMessage>("sendMessage", { ...base, text: chunk.html, parse_mode: "HTML" });
    } catch (err) {
      if (!isParseError(err)) throw err;
      sent = await this.call<TgMessage>("sendMessage", { ...base, text: chunk.plain });
    }
    return { chatId, messageId: String(sent.message_id) };
  }

  private async editChunk(ref: MessageRef, chunk: TelegramChunk, extra: object = {}): Promise<void> {
    const base = { chat_id: ref.chatId, message_id: Number(ref.messageId), link_preview_options: { is_disabled: true }, ...extra };
    try {
      try {
        await this.call("editMessageText", { ...base, text: chunk.html, parse_mode: "HTML" });
      } catch (err) {
        if (!isParseError(err)) throw err;
        await this.call("editMessageText", { ...base, text: chunk.plain });
      }
    } catch (err) {
      if (!isNotModified(err)) throw err;
    }
  }

  async send(chatId: string, text: string): Promise<MessageRef> {
    let ref: MessageRef | undefined;
    for (const chunk of this.chunks(text)) ref = await this.sendChunk(chatId, chunk);
    return ref!;
  }

  async edit(ref: MessageRef, text: string): Promise<void> {
    await this.editChunk(ref, this.cut(text));
  }

  async typing(chatId: string): Promise<void> {
    await this.call("sendChatAction", { chat_id: chatId, action: "typing" });
  }

  async ask(chatId: string, text: string, buttons: Button[], stacked = false): Promise<MessageRef> {
    const chunks = this.chunks(text);
    const last = chunks.pop()!;
    for (const chunk of chunks) await this.sendChunk(chatId, chunk);
    return this.sendChunk(chatId, last, { reply_markup: { inline_keyboard: stacked ? buttons.flatMap((b) => keyboard([b])) : keyboard(buttons) } });
  }

  async settle(ref: MessageRef, text: string): Promise<void> {
    await this.editChunk(ref, this.cut(text), { reply_markup: { inline_keyboard: [] } });
  }
}
