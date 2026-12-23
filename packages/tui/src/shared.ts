import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Session } from "@fry/core";
import { attachmentBlock } from "./components.js";
import { CONTEXT_COMMANDS } from "./context-commands.js";

/**
 * Pieces of the chat screen that other surfaces reuse (the GUI server, Phase 7 §6): the command
 * list, the /init prompt, and "@path" attachments.
 */

/** What the user typed of a message, without the files and command text Fry added for the model. */
export function typedText(message: string): string {
  const added = message.search(/\n\n<(?:file path="|command-expansion name="|hook-context>|assumption-rejected>)/);
  return added < 0 ? message : message.slice(0, added);
}

/** What /init asks the model to do. */
export const INIT_PROMPT = `Look through this project and write an AGENTS.md file at its root for future coding agents. Cover: what the project is, how it is laid out, how to build, test and lint it (the exact commands), code style and conventions you can see, and anything surprising. Keep it short and factual, under about 80 lines; do not invent anything you cannot confirm from the files. If an AGENTS.md or CLAUDE.md already exists, read it and improve it instead of starting over.`;

/** What `/pause` does and says; the same in every place. */
export function pauseWork(session: Session): string {
  if (session.resume()) return "Going on.";
  if (!session.busy) return "Nothing is running.";
  return session.pause() ? "Fry finishes the current step, then waits. /pause again, or any message, goes on." : "This agent works with its own tools, so Fry cannot pause it. Esc stops it.";
}

/** Built-in slash commands, in the order /help lists them. */
export const COMMANDS = [
  { name: "help", description: "Show commands and keys" },
  { name: "model", description: "Pick a model, or /model <name>", argumentHint: "<name>" },
  { name: "effort", description: "Reasoning effort: off, low, medium, high, max", argumentHint: "<level>" },
  { name: "new", description: "Start a new session" },
  { name: "next", description: "Send a message after the current work, not in the middle of it", argumentHint: "<message>" },
  { name: "now", description: "Send a message at once; a running command goes on in the background", argumentHint: "<message>" },
  { name: "btw", description: "Ask something on the side; the work goes on and does not see it", argumentHint: "<question>" },
  { name: "status", description: "What Fry is doing right now, without asking the model" },
  { name: "pause", description: "Finish the current step, then wait; /pause again goes on" },
  { name: "taste", description: "One rule for AGENTS.md from what you changed in Fry's code; it is added on your yes", argumentHint: "[yes | no | notes | forget]" },
  { name: "phone", description: "Go on with this session on your phone (needs fry gateway); it stops here" },
  { name: "here", description: "Bring the session open on your phone, in the browser or by voice here" },
  { name: "night", description: "The last night shift: its report, /night show 2, /night yes 2, /night no 2", argumentHint: "[show | yes | no] [n]" },
  { name: "offline", description: "What leaves this computer, and what tried to (fry --offline keeps everything here)" },
  { name: "change", description: "What Fry assumed, and what followed from it; disagree, and it reworks that", argumentHint: "[<number>] [<what you want>]" },
  { name: "sessions", description: "Open a recent session" },
  { name: "usage", description: "Tokens, cache and cost for this session" },
  { name: "receipt", description: "What the last work changed, how it was checked and what was seen; /receipt all for the session", argumentHint: "[all]" },
  { name: "project", description: "The project's test and check commands; /project test = <command> corrects one", argumentHint: "[test = <command>]" },
  { name: "mode", description: "Permission mode: ask, auto-edit, auto, full, plan, unrestricted", argumentHint: "<mode>" },
  { name: "todos", description: "Show the task list" },
  { name: "init", description: "Write an AGENTS.md describing this project" },
  { name: "thinking", description: "Show or hide the model's thinking" },
  { name: "extensions", description: "Skills, commands, agents, hooks and MCP servers that were loaded" },
  { name: "workflow", description: "Run a workflow: /workflow <name> key=value …, or list them", argumentHint: "<name> [key=value …]" },
  { name: "delegate", description: "Hand a goal to agents in git worktrees; verify, then merge what passes", argumentHint: "<goal> [--agents a,b] [--check cmd]" },
  { name: "helpers", description: "Helpers Fry started: open, message or stop one; /helpers on lets Fry go on while they work", argumentHint: "[send|stop|show|take|go|drop t1 | on | off]" },
  { name: "goal", description: "Keep working until a goal is met: /goal <condition> [--check cmd] [--max n]", argumentHint: "<condition>" },
  { name: "agents", description: "Set up coding agents: install, sign in, choose one as the model" },
  { name: "memory", description: "What Fry remembers; /memory edit [user|memory|project|soul] opens a file" },
  { name: "remember", description: "Save something for future sessions: /remember <text>" },
  { name: "doctor", description: "Check what works and what does not, with fixes" },
  { name: "gateway", description: "Chat with Fry from Telegram: connect a bot, approve people" },
  { name: "remote", description: "Drive this session from a browser or phone: /remote [--host addr], /remote off", argumentHint: "[--host addr | off]" },
  { name: "live", description: "Let Fry see and use apps on the screen: /live <apps|all>, then pause, resume, stop, undo, log; /live apps mail=look sets one app", argumentHint: "<apps|all> | pause | resume | stop | apps | undo | log" },
  { name: "watch", description: "Show Fry once how you do something in your apps, and keep it as a routine", argumentHint: "[<what it is> | done | cancel]" },
  { name: "routine", description: "Things Fry does the same way each time, without a model: /routine save <name> keeps what it just did", argumentHint: "[<name> key=value | save | show | ok | remove]" },
  { name: "try", description: "Fry starts your app and uses it like a person, then says what works and what does not", argumentHint: "[what to try] [--app]" },
  { name: "voice", description: "Talk to Fry while live control is on: /voice on, off, talk, status, wake, open", argumentHint: "on | off | talk | status | wake | open" },
  { name: "theme", description: "Pick a colour theme, previewed as you move; /theme <name> sets one", argumentHint: "<name>" },
  { name: "keys", description: "Every key binding, and where to change them" },
  { name: "exit", description: "Quit Fry" },
  ...CONTEXT_COMMANDS,
];


/** Text with each "@path" file appended as a block; `read` lists files attached whole. */
export function withAttachments(cwd: string, text: string): { text: string; read: string[] } {
  const blocks: string[] = [];
  const read: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/(?:^|\s)@(?:"([^"]+)"|(\S+))/g)) {
    const token = m[1] ?? m[2] ?? "";
    const candidates = m[1] ? [token] : [token, token.replace(/[.,;:!?)\]}'"]+$/, "")];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const file = readAttachment(cwd, candidate);
      if (!file) continue;
      if (!seen.has(file.path)) {
        seen.add(file.path);
        blocks.push(file.block);
        // A file attached whole counts as read, so the model can edit it straight away.
        if (file.complete) read.push(file.abs);
      }
      break;
    }
  }
  return { text: blocks.length > 0 ? `${text}\n\n${blocks.join("\n\n")}` : text, read };
}

/** Files larger than this are cut when attached with "@". */
const MAX_ATTACHMENT_BYTES = 100 * 1024;

/** Read a file named by an "@" mention: it must be a text file inside `cwd`. */
export function readAttachment(cwd: string, token: string): { path: string; abs: string; block: string; complete: boolean } | undefined {
  const abs = resolve(cwd, token);
  const rel = relative(cwd, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  let size: number;
  try {
    const stat = statSync(abs);
    if (!stat.isFile()) return undefined;
    size = stat.size;
  } catch {
    return undefined;
  }
  let bytes: Buffer;
  try {
    const fd = openSync(abs, "r");
    try {
      const buffer = Buffer.alloc(Math.min(size, MAX_ATTACHMENT_BYTES));
      bytes = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  if (bytes.subarray(0, 8192).includes(0)) return undefined;
  let text = bytes.toString("utf8");
  if (size > MAX_ATTACHMENT_BYTES) {
    const cut = text.lastIndexOf("\n");
    if (cut > 0) text = text.slice(0, cut);
    text += `\n… (cut: the first ${Math.round(MAX_ATTACHMENT_BYTES / 1024)} KB of ${Math.round(size / 1024)} KB)`;
  }
  const path = rel.split(sep).join("/");
  return { path, abs, block: attachmentBlock(path, text), complete: size <= MAX_ATTACHMENT_BYTES };
}
