import { afterEach, describe, expect, it } from "vitest";
import { splitMessage, toTelegramChunks, toTelegramHtml } from "../src/gateway/markdown.js";
import { TelegramAdapter, TelegramError, telegramGetMe } from "../src/gateway/telegram.js";
import type { ButtonPress, IncomingMessage } from "../src/gateway/types.js";
import { type FakeTelegram, parseTelegramHtml, startFakeTelegram } from "./fixtures/fake-telegram.js";

// ── Markdown → Telegram HTML ────────────────────────────────────

describe("toTelegramHtml", () => {
  it("escapes HTML outside formatting", () => {
    expect(toTelegramHtml("a < b && c > d")).toBe("a &lt; b &amp;&amp; c &gt; d");
    expect(toTelegramHtml("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("formats bold, italic, strikethrough and inline code", () => {
    expect(toTelegramHtml("**bold** and __also__")).toBe("<b>bold</b> and <b>also</b>");
    expect(toTelegramHtml("*it* and _also_")).toBe("<i>it</i> and <i>also</i>");
    expect(toTelegramHtml("***both***")).toBe("<b><i>both</i></b>");
    expect(toTelegramHtml("~~gone~~")).toBe("<s>gone</s>");
    expect(toTelegramHtml("run `npm test` now")).toBe("run <code>npm test</code> now");
    expect(toTelegramHtml("**bold with *italic* inside**")).toBe("<b>bold with <i>italic</i> inside</b>");
  });

  it("does not italicise snake_case, arithmetic or lone stars", () => {
    expect(toTelegramHtml("call my_func_name and some_var_")).toBe("call my_func_name and some_var_");
    expect(toTelegramHtml("2*3*4 = 24")).toBe("2*3*4 = 24");
    expect(toTelegramHtml("a * b * c")).toBe("a * b * c");
    expect(toTelegramHtml("see https://example.com/_next/static_")).toBe("see https://example.com/_next/static_");
    expect(toTelegramHtml("\\*not italic\\*")).toBe("*not italic*");
  });

  it("leaves code untouched", () => {
    expect(toTelegramHtml("`**not bold** <tag> a_b_`")).toBe("<code>**not bold** &lt;tag&gt; a_b_</code>");
    const md = "```ts\nconst x = a < b && *p;\n// **no**\n```";
    expect(toTelegramHtml(md)).toBe('<pre><code class="language-ts">const x = a &lt; b &amp;&amp; *p;\n// **no**</code></pre>');
    expect(toTelegramHtml("```\n# not a heading\n- not a list\n```")).toBe("<pre># not a heading\n- not a list</pre>");
    expect(toTelegramHtml("``code with ` tick``")).toBe("<code>code with ` tick</code>");
  });

  it("converts safe links and leaves others as text", () => {
    expect(toTelegramHtml("[docs](https://example.com/a?b=1&c=\"2\")")).toBe('<a href="https://example.com/a?b=1&amp;c=&quot;2&quot;">docs</a>');
    expect(toTelegramHtml("[**bold** link](https://x.io)")).toBe('<a href="https://x.io"><b>bold</b> link</a>');
    expect(toTelegramHtml("[mail](mailto:a@b.c) [tg](tg://resolve?domain=x)")).toBe('<a href="mailto:a@b.c">mail</a> <a href="tg://resolve?domain=x">tg</a>');
    expect(toTelegramHtml("[bad](javascript:alert(1))")).toBe("[bad](javascript:alert(1))");
    expect(toTelegramHtml("[file](./src/app.ts)")).toBe("[file](./src/app.ts)");
    expect(toTelegramHtml("<https://example.com>")).toBe('<a href="https://example.com">https://example.com</a>');
  });

  it("turns headings into bold, bullets into dots, quotes into blockquotes", () => {
    expect(toTelegramHtml("# Title\n## Sub *x*")).toBe("<b>Title</b>\n<b>Sub <i>x</i></b>");
    expect(toTelegramHtml("- one\n* two\n  - nested `x`")).toBe("• one\n• two\n  • nested <code>x</code>");
    expect(toTelegramHtml("- [ ] todo\n- [x] done")).toBe("• ☐ todo\n• ☑ done");
    expect(toTelegramHtml("1. first\n2. second")).toBe("1. first\n2. second");
    expect(toTelegramHtml("> quoted **text**\n> more\nafter")).toBe("<blockquote>quoted <b>text</b>\nmore</blockquote>\nafter");
  });

  it("keeps tables as aligned preformatted text", () => {
    const md = "| Name | Size |\n|---|---:|\n| `a.ts` | 10 |\n| b<c | 2000 |\n\nafter";
    expect(toTelegramHtml(md)).toBe("<pre>Name | Size\n-----+-----\na.ts | 10\nb&lt;c  | 2000</pre>\n\nafter");
  });

  it("always produces HTML Telegram accepts", () => {
    const samples = [
      "**a *b** c*",
      "*unclosed **bold",
      "```\nunclosed fence",
      "x_y_z and _a_b_ __c__d",
      "[a](https://x.io/(paren)) and [b](http://y.io)",
      "> - quoted list\n> # quoted heading",
      "&amp; already &lt;escaped&gt;",
    ];
    for (const md of samples) {
      const parsed = parseTelegramHtml(toTelegramHtml(md));
      expect("error" in parsed ? `${md} → ${parsed.error}` : "ok").toBe("ok");
    }
  });
});

// ── splitting ───────────────────────────────────────────────────

describe("splitMessage", () => {
  it("returns short text whole and blank text as nothing", () => {
    expect(splitMessage("hello", 10)).toEqual(["hello"]);
    expect(splitMessage("  \n\n ", 10)).toEqual([]);
  });

  it("keeps every chunk within the limit and loses no words", () => {
    const words = Array.from({ length: 800 }, (_, i) => `word${i}`);
    const text = words.join(" ");
    const chunks = splitMessage(text, 300);
    expect(chunks.length).toBeGreaterThan(10);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(300);
    expect(chunks.join(" ").split(/\s+/)).toEqual(words);
  });

  it("prefers paragraph breaks, then line breaks", () => {
    const para = (n: number, ch: string) => ch.repeat(n);
    expect(splitMessage(`${para(60, "a")}\n${para(10, "b")}\n\n${para(50, "c")}`, 100)).toEqual([`${para(60, "a")}\n${para(10, "b")}`, para(50, "c")]);
    expect(splitMessage(`${para(60, "a")}\n${para(60, "b")}`, 100)).toEqual([para(60, "a"), para(60, "b")]);
  });

  it("does not cut inside a code block that fits in a message", () => {
    const code = `\`\`\`js\n${Array.from({ length: 6 }, (_, i) => `line ${i}`).join("\n")}\n\`\`\``;
    const text = `Intro line.\n${code}\nAfter.`;
    const chunks = splitMessage(text, code.length + 5);
    expect(chunks).toContain(code);
    for (const c of chunks) expect((c.match(/```/g) ?? []).length % 2).toBe(0);
  });

  it("closes and reopens a fence when a code block is longer than the limit", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `console.log(${i});`);
    const text = `Here:\n\`\`\`ts\n${lines.join("\n")}\n\`\`\`\nDone.`;
    const chunks = splitMessage(text, 200);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(200);
      expect((c.match(/^```/gm) ?? []).length % 2).toBe(0);
    }
    const codeChunks = chunks.filter((c) => c.includes("console.log"));
    for (const c of codeChunks) expect(c.startsWith("```ts\n") || c.startsWith("Here:")).toBe(true);
    // Every line survives exactly once.
    const all = chunks.join("\n");
    for (const l of lines) expect(all.split(l).length - 1).toBe(1);
  });

  it("hard-cuts a single very long code line", () => {
    const text = `\`\`\`\n${"x".repeat(500)}\n\`\`\``;
    const chunks = splitMessage(text, 120);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(120);
      expect(c.startsWith("```")).toBe(true);
      expect(c.endsWith("```")).toBe(true);
    }
    expect(chunks.join("").replace(/```|\n/g, "")).toBe("x".repeat(500));
  });

  it("re-splits a chunk whose HTML grows past the limit", () => {
    const text = "<&>".repeat(2000); // 6000 chars of Markdown, about 3× longer as HTML
    const chunks = toTelegramChunks(text, 4096);
    for (const c of chunks) {
      expect(c.html.length).toBeLessThanOrEqual(4096);
      expect(c.plain.length).toBeLessThanOrEqual(4096);
    }
    expect(chunks.map((c) => c.plain).join("")).toBe(text);
  });
});

// ── the adapter against a fake Bot API ──────────────────────────

describe("TelegramAdapter", () => {
  let tg: FakeTelegram;
  let adapter: TelegramAdapter | undefined;
  const sleeps: number[] = [];
  const fastSleep = async (ms: number) => {
    sleeps.push(ms);
    await new Promise((r) => setTimeout(r, 1));
  };

  async function connect(events: Partial<Parameters<TelegramAdapter["start"]>[0]> = {}) {
    tg = await startFakeTelegram();
    adapter = new TelegramAdapter({ token: tg.token, apiBase: tg.apiBase, sleep: fastSleep });
    await adapter.start({ message: () => {}, button: () => {}, ...events });
    return adapter;
  }

  afterEach(async () => {
    await adapter?.stop();
    adapter = undefined;
    await tg?.close();
    sleeps.length = 0;
  });

  it("checks the token with getMe", async () => {
    tg = await startFakeTelegram();
    expect(await telegramGetMe(tg.token, { apiBase: tg.apiBase })).toEqual({ id: tg.bot.id, username: "fry_test_bot", firstName: "Fry Test" });
    await expect(telegramGetMe("999:wrong-token", { apiBase: tg.apiBase })).rejects.toThrow(/Unauthorized/);
  });

  it("start() fails on a bad token, without the token in the message", async () => {
    tg = await startFakeTelegram();
    const token = "424242:SECRET-wrong-token";
    const bad = new TelegramAdapter({ token, apiBase: tg.apiBase });
    const err = await bad.start({ message: () => {}, button: () => {} }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TelegramError);
    expect((err as TelegramError).code).toBe(401);
    expect((err as Error).message).toMatch(/Unauthorized/);
    expect((err as Error).message).not.toContain("SECRET");
  });

  it("network errors never show the token", async () => {
    const token = "424242:SECRET-token";
    const failing = (async (url: string | URL | Request) => {
      throw new TypeError(`connect failed for ${String(url)}`);
    }) as typeof fetch;
    const err = await telegramGetMe(token, { apiBase: "http://127.0.0.1:1", fetch: failing }).then(
      () => new Error("no error"),
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(TelegramError);
    expect(err.message).toContain("bot***");
    expect(err.message).not.toContain("SECRET");
  });

  it("receives messages, with names and chat kinds", async () => {
    const got: IncomingMessage[] = [];
    await connect({ message: (m) => got.push(m) });
    tg.userSays("hello");
    tg.userSays("hi all", { id: 2002, firstName: "Ann", lastName: "Lee", chatId: -500, chatType: "group" });
    tg.queueUpdate({ message: { message_id: 900, from: { id: 1001, first_name: "Tester" }, chat: { id: 1001, type: "private" }, caption: "a photo caption" } });
    tg.queueUpdate({ message: { message_id: 901, from: { id: 1001, first_name: "Tester" }, chat: { id: 1001, type: "private" }, sticker: {} } });
    await tg.waitFor(() => got.length >= 3);
    expect(got).toEqual([
      { chatId: "1001", userId: "1001", userName: "Tester", text: "hello", private: true },
      { chatId: "-500", userId: "2002", userName: "Ann Lee", text: "hi all", private: false },
      { chatId: "1001", userId: "1001", userName: "Tester", text: "a photo caption", private: true },
    ]);
    // Confirmed updates are not delivered twice.
    tg.userSays("again");
    await tg.waitFor(() => got.length >= 4);
    expect(got.map((m) => m.text)).toEqual(["hello", "hi all", "a photo caption", "again"]);
    const poll = tg.calls.filter((c) => c.method === "getUpdates").at(-1)!;
    expect(poll.body).toMatchObject({ timeout: 30, allowed_updates: ["message", "callback_query"] });
  });

  it("receives button presses and always answers them", async () => {
    const presses: ButtonPress[] = [];
    const a = await connect({ button: (b) => presses.push(b) });
    const ref = await a.ask("1001", "Allow?", [
      { text: "Yes", data: "y" },
      { text: "No", data: "n" },
    ]);
    const cb = tg.press(Number(ref.messageId), "y");
    await tg.waitFor(() => presses.length === 1 && tg.answered.length === 1);
    expect(presses[0]).toEqual({ chatId: "1001", userId: "1001", userName: "Tester", ref, data: "y" });
    expect(tg.answered).toEqual([cb]);
  });

  it("sends Markdown as HTML without link previews", async () => {
    const a = await connect();
    const ref = await a.send("1001", "**Done** in `src/app.ts`");
    expect(ref).toEqual({ chatId: "1001", messageId: String(tg.sent[0]!.messageId) });
    expect(tg.sent[0]).toMatchObject({ text: "Done in src/app.ts", html: "<b>Done</b> in <code>src/app.ts</code>", parseMode: "HTML" });
    expect(tg.calls.find((c) => c.method === "sendMessage")!.body.link_preview_options).toEqual({ is_disabled: true });
  });

  it("splits long text into several messages and returns the last", async () => {
    const a = await connect();
    const paragraphs = Array.from({ length: 30 }, (_, i) => `Paragraph ${i}. ${"lorem ipsum ".repeat(30)}`);
    const ref = await a.send("1001", paragraphs.join("\n\n"));
    expect(tg.sent.length).toBeGreaterThan(1);
    for (const m of tg.sent) expect(m.html!.length).toBeLessThanOrEqual(4096);
    expect(ref.messageId).toBe(String(tg.sent.at(-1)!.messageId));
    const all = tg.sent.map((m) => m.text).join("\n\n");
    for (const p of paragraphs) expect(all).toContain(p.trim());
  });

  it("falls back to plain text when Telegram rejects the HTML", async () => {
    const a = await connect();
    tg.failNext("sendMessage", 400, { description: "Bad Request: can't parse entities: Unsupported start tag \"x\" at byte offset 3" });
    await a.send("1001", "**bold** text");
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]).toMatchObject({ text: "**bold** text" });
    expect(tg.sent[0]!.parseMode).toBeUndefined();
  });

  it("other send errors are thrown", async () => {
    const a = await connect();
    tg.failNext("sendMessage", 403, { description: "Forbidden: bot was blocked by the user" });
    await expect(a.send("1001", "hi")).rejects.toMatchObject({ code: 403, message: expect.stringMatching(/blocked/) });
  });

  it("honours retry_after on 429", async () => {
    const a = await connect();
    tg.failNext("sendMessage", 429, { description: "Too Many Requests: retry after 3", parameters: { retry_after: 3 } });
    await a.send("1001", "after the wait");
    expect(sleeps).toContain(3000);
    expect(tg.sent.map((m) => m.text)).toEqual(["after the wait"]);
  });

  it("gives up after three tries of 429", async () => {
    const a = await connect();
    for (let i = 0; i < 3; i++) tg.failNext("sendChatAction", 429, { description: "Too Many Requests", parameters: { retry_after: 1 } });
    await expect(a.typing("1001")).rejects.toMatchObject({ code: 429, retryAfter: 1 });
    expect(tg.actions).toEqual([]);
  });

  it("edits in place and ignores 'message is not modified'", async () => {
    const a = await connect();
    const ref = await a.send("1001", "⏳ Working");
    await a.edit(ref, "✓ **Done**");
    await a.edit(ref, "✓ **Done**");
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]).toMatchObject({ text: "✓ Done", html: "✓ <b>Done</b>" });
    expect(tg.edits).toHaveLength(1);
    expect(tg.calls.filter((c) => c.method === "editMessageText")).toHaveLength(2);
  });

  it("cuts an edit that is too long instead of splitting it", async () => {
    const a = await connect();
    const ref = await a.send("1001", "start");
    await a.edit(ref, "line\n".repeat(2000));
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]!.text.length).toBeLessThanOrEqual(4096);
    expect(tg.sent[0]!.text.endsWith("…")).toBe(true);
  });

  it("asks with buttons and settles by removing them", async () => {
    const a = await connect();
    const ref = await a.ask("1001", "🔐 Run `rm -rf build/`?", [
      { text: "Allow once", data: "once" },
      { text: "Allow for this session", data: "session" },
      { text: "Deny", data: "deny" },
    ]);
    expect(tg.sent[0]!.keyboard).toEqual([
      [
        { text: "Allow once", data: "once" },
        { text: "Allow for this session", data: "session" },
        { text: "Deny", data: "deny" },
      ],
    ]);
    await a.settle(ref, "✓ Allowed once by Tester");
    expect(tg.sent[0]).toMatchObject({ text: "✓ Allowed once by Tester" });
    expect(tg.sent[0]!.buttons).toBeUndefined();

    await a.ask(
      "1001",
      "Pick",
      ["a", "b", "c", "d", "e"].map((x) => ({ text: x, data: x })),
    );
    expect(tg.sent[1]!.keyboard!.map((row) => row.map((b) => b.data))).toEqual([["a", "b"], ["c", "d"], ["e"]]);
  });

  it("shows typing", async () => {
    const a = await connect();
    await a.typing("1001");
    expect(tg.actions).toEqual(["typing"]);
  });

  it("stop() ends a held long poll promptly", async () => {
    const a = await connect();
    await tg.waitFor(() => tg.heldPolls === 1);
    const started = Date.now();
    await a.stop();
    expect(Date.now() - started).toBeLessThan(500);
    await tg.waitFor(() => tg.heldPolls === 0);
    const polls = tg.calls.filter((c) => c.method === "getUpdates").length;
    await new Promise((r) => setTimeout(r, 50));
    expect(tg.calls.filter((c) => c.method === "getUpdates").length).toBe(polls);
    adapter = undefined;
  });

  it("reports network errors and keeps polling with backoff", async () => {
    const errors: Error[] = [];
    tg = await startFakeTelegram();
    const realFetch = fetch;
    let failures = 2;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/getUpdates") && failures > 0) {
        failures--;
        throw new TypeError("fetch failed");
      }
      return realFetch(input, init);
    }) as typeof fetch;
    const got: string[] = [];
    adapter = new TelegramAdapter({ token: tg.token, apiBase: tg.apiBase, fetch: flaky, sleep: fastSleep });
    await adapter.start({ message: (m) => got.push(m.text), button: () => {}, error: (e) => errors.push(e) });
    tg.userSays("still there?");
    await tg.waitFor(() => got.length === 1);
    expect(errors).toHaveLength(2);
    expect(sleeps.slice(0, 2)).toEqual([1000, 2000]);
    for (const e of errors) expect(e.message).not.toContain(tg.token);
  });

  it("reports a 409 conflict clearly and keeps trying", async () => {
    const errors: Error[] = [];
    const got: string[] = [];
    await connect({ message: (m) => got.push(m.text), error: (e) => errors.push(e) });
    // The first poll is already held; the conflict hits the next one.
    tg.failNext("getUpdates", 409, { description: "Conflict: terminated by other getUpdates request" });
    tg.userSays("one");
    await tg.waitFor(() => errors.length === 1);
    tg.userSays("two");
    await tg.waitFor(() => got.length === 2);
    expect(errors[0]!.message).toMatch(/another program/i);
    expect(sleeps).toContain(30_000);
  });
});
