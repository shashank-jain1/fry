import type { ConversationMessage, ToolCallPart } from "@fry/core";

export interface DemoToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface DemoReply {
  thinking: string;
  /** The visible reply, before any tool calls. May be empty. */
  text: string;
  calls?: DemoToolCall[];
}

/**
 * The demo model's next reply for a conversation. Asked to look around, it runs a short
 * scripted plan with real tool calls (todo, glob, bash, read), one step per model call,
 * driven by the tool results it gets back. Anything else gets a plain chat reply.
 */
export function demoStep(messages: readonly ConversationMessage[], turn: number): DemoReply {
  const at = messages.findLastIndex((m) => m.role === "user");
  const last = messages[at];
  const asked = last?.role === "user" ? userWords(last.text) : "";
  if (!TOUR.test(asked)) return demoReply(asked, turn);

  // Everything since the user's message: the calls made so far and their results.
  const since = messages.slice(at + 1);
  const calls = since.flatMap((m) => (m.role === "assistant" ? m.parts.filter((p): p is ToolCallPart => p.type === "toolCall") : []));
  const results = new Map(since.flatMap((m) => (m.role === "tool" ? [[m.callId, m] as const] : [])));
  const resultOf = (name: string) => {
    const call = calls.findLast((c) => c.name === name);
    return call ? results.get(call.id) : undefined;
  };

  if (calls.some((c) => c.name === "todo" && todosDone(c.args))) return tourClosing();
  if (!calls.some((c) => c.name === "glob")) return tourStart();
  const listing = resultOf("glob");
  const files = listing && !listing.isError ? listedFiles(listing.content) : [];
  const found: Listing = listing?.isError
    ? { error: firstLine(listing.content) }
    : { count: files.length + Number(listing?.content.match(/\[(\d+) more not shown/)?.[1] ?? 0) };
  // Without a listing, README.md is still worth a try.
  const target = pickFile(files) ?? ("error" in found ? "README.md" : undefined);
  if (target && !calls.some((c) => c.name === "read")) return tourRead(found, target);
  return tourSummary(found, target, resultOf("read"), resultOf("bash"));
}

type ToolResult = Extract<ConversationMessage, { role: "tool" }>;
/** What the glob step found: a file count, or why it failed. */
type Listing = { count: number } | { error: string };

/** Phrases that start the tool tour. */
const TOUR = /\b(look around|explore|tour|demo tools|show (me )?(the |your )?tools|what'?s (in )?(here|this)|files?|folders?|director(y|ies)|projects?|repo(sitory)?|code(base)?)\b/i;

/** The user's own words: notes Fry attaches to the message (environment, instructions, shell output) removed. */
function userWords(text: string): string {
  return text.replace(/<(environment|project-instructions|user-shell-command)>[\s\S]*?<\/\1>\s*/g, "").trim();
}

const TASKS = ["List the files in this folder", "Read the main project file", "Summarise what I found"];

function todos(done: number): DemoToolCall {
  return {
    name: "todo",
    args: { todos: TASKS.map((content, i) => ({ content, status: i < done ? "completed" : i === done ? "in_progress" : "pending" })) },
  };
}

function todosDone(args: Record<string, unknown>): boolean {
  const list = args.todos;
  return Array.isArray(list) && list.length > 0 && list.every((t) => (t as { status?: unknown }).status === "completed");
}

function tourStart(): DemoReply {
  return {
    thinking:
      "The user wants a look around. I'll keep a short task list, list the files, and check the working tree, all in one step.",
    text: "I'll take a quick look around this folder.",
    calls: [
      todos(0),
      { name: "glob", args: { pattern: "*" } },
      { name: "bash", args: { command: "git status --short 2>/dev/null || ls", description: "Check the working tree" } },
    ],
  };
}

function tourRead(found: Listing, target: string): DemoReply {
  return {
    thinking:
      "count" in found
        ? `The listing shows ${plural(found.count, "file")}. ${target} should say what this project is, so I'll read it next.`
        : `glob could not run, so I'll try ${target}, which most projects have.`,
    text: "",
    calls: [todos(1), { name: "read", args: { path: target } }],
  };
}

function tourSummary(found: Listing, target: string | undefined, read: ToolResult | undefined, status: ToolResult | undefined): DemoReply {
  const title = target && read && !read.isError ? describeFile(target, read.content) : undefined;
  const changes = status && !status.isError ? gitChanges(status.content) : undefined;
  const lines = ["## What I found", ""];
  if ("count" in found) lines.push(`- **${plural(found.count, "file")}** in this folder`);
  else lines.push(`- \`glob\` could not run here: ${escapeMd(found.error)}`);
  if (target && title) lines.push(`- \`${target}\` introduces it as **${escapeMd(title)}**`);
  else if (target && read?.isError) lines.push(`- \`${target}\` could not be read: ${escapeMd(firstLine(read.content))}`);
  else if (target) lines.push(`- \`${target}\` is the first file I looked at`);
  if (changes === 0) lines.push("- The git working tree is clean");
  else if (changes !== undefined) lines.push(`- Git shows **${plural(changes, "uncommitted change")}**`);
  lines.push(
    "",
    "| Step | Tools | Why |",
    "|---|---|---|",
    "| 1 | `todo`, `glob`, `bash` | Plan, list files, check git |",
    ...(target ? ["| 2 | `todo`, `read` | Read the main file |"] : []),
    `| ${target ? 3 : 2} | \`todo\` | Close the list |`,
    "",
    "Every result above came from a real tool call in this folder. The steps were scripted by the offline demo model; connect a real model to have Fry do actual work.",
  );
  return {
    thinking: title ? `${target} opens with "${title}". That is enough for a short summary.` : "That is enough for a short summary.",
    text: lines.join("\n"),
    calls: [todos(TASKS.length)],
  };
}

function tourClosing(): DemoReply {
  return {
    thinking: "Every task on the list is complete, so I can end the turn.",
    text: "That's the tour. To have Fry work on this folder for real, set `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` (or run `fry auth set <provider>`) and start `fry --model sonnet`.",
  };
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

/** Paths from a glob result: one per line, notes in brackets skipped. */
function listedFiles(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("[") && !line.startsWith("(") && !/^no (files|matches|paths)\b/i.test(line));
}

/** README.md or package.json, preferring the top level; otherwise the first file listed (the newest). */
function pickFile(files: string[]): string | undefined {
  const base = (path: string) => (path.split("/").at(-1) ?? path).toLowerCase();
  const readme = (f: string) => /^readme(\.md)?$/.test(base(f));
  const pkg = (f: string) => base(f) === "package.json";
  const top = files.filter((f) => !f.includes("/"));
  return top.find(readme) ?? top.find(pkg) ?? files.find(readme) ?? files.find(pkg) ?? files[0];
}

/** A title for a file from its `read` result (numbered lines): the first heading, a package name, or the first line. */
function describeFile(path: string, read: string): string | undefined {
  const lines = read
    .split("\n")
    .filter((line) => /^\s*\d+\t/.test(line))
    .map((line) => line.replace(/^\s*\d+\t/, ""));
  if (path.toLowerCase().endsWith(".json")) {
    const name = lines.join("\n").match(/"name"\s*:\s*"([^"]+)"/);
    if (name?.[1]) return name[1];
  }
  const heading = lines.map((line) => line.match(/^#{1,6}\s+(.+)$/)?.[1]).find((h) => h !== undefined);
  const first = heading ?? lines.find((line) => line.trim().length > 0)?.trim();
  return first && first.length > 80 ? `${first.slice(0, 77)}...` : first;
}

/** Number of `git status --short` entries, 0 for a clean tree, undefined when the output is something else. */
function gitChanges(output: string): number | undefined {
  const lines = output.split("\n").filter((line) => line.trim().length > 0 && !/^\s*[[(]/.test(line));
  if (lines.length === 0) return 0;
  return lines.every((line) => /^[ MADRCUT?!]{2} \S/.test(line)) ? lines.length : undefined;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * Replies for the offline demo model. It needs no API key, streams at a realistic pace,
 * and exercises every part of the renderer: thinking, headings, lists, tables and code.
 */
export function demoReply(userText: string, turn: number): { thinking: string; text: string } {
  const asked = userWords(userText);
  const quoted = asked.length > 120 ? `${asked.slice(0, 117)}...` : asked;

  const thinking = [
    `The user wrote: "${quoted}".`,
    "I am the offline demo model, so I cannot actually answer this.",
    "The useful thing is to show what Fry renders and how to connect a real model.",
  ].join(" ");

  if (turn > 1) {
    return {
      thinking,
      text: [
        `You said: **${escapeMd(quoted)}**`,
        "",
        `That's message ${turn} in this session. Everything you see here is replayed from the session log, so \`fry replay\` shows it again exactly.`,
        "",
        "Connect a real model to get real answers:",
        "",
        "```bash",
        "export ANTHROPIC_API_KEY=...   # Claude",
        "export GEMINI_API_KEY=...      # Gemini",
        "fry --model sonnet",
        "```",
      ].join("\n"),
    };
  }

  return {
    thinking,
    text: [
      "## Hello from Fry",
      "",
      `You said: **${escapeMd(quoted)}**`,
      "",
      "This is the **offline demo model**. It streams a scripted reply so you can see the terminal UI without an API key.",
      "",
      "What this build already does:",
      "",
      "- Streams replies with flicker-free, differential rendering",
      "- Writes every message to a SQLite event log you can **resume** and **replay**",
      "- Tracks tokens, prompt-cache hits and cost per turn",
      "",
      "| Model | How to use it |",
      "|---|---|",
      "| Claude | set `ANTHROPIC_API_KEY`, then `fry --model sonnet` |",
      "| Gemini | set `GEMINI_API_KEY`, then `fry --model gemini` |",
      "",
      "```ts",
      "// Every turn is rebuilt from the log before it is sent:",
      "const messages = projectConversation(log.events(sessionId));",
      "```",
      "",
      "Ask me to **look around** to watch real tool calls, or type `/help` for commands.",
    ].join("\n"),
  };
}

function escapeMd(text: string): string {
  return text.replace(/([*_`\\[\]])/g, "\\$1");
}
