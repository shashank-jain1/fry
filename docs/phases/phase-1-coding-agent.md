# Phase 1 — Coding agent

**Status:** built and tested offline, 15 Dec 2026. Real-model runs are still to do (no API key on the build machine).

**Goal:** Fry can fix a real bug in a repository end to end: find it, edit files, run the tests, and show its work as it goes.

**Depends on:** Phase 0. Real-model checks need an Anthropic or Gemini API key.

---

## 1. What changes from Phase 0

Phase 0 was a chat: one model call per user message, text in and text out. Phase 1 turns each user message into a **turn** made of **steps**. In each step the model may call tools. Fry runs the tools, sends the results back, and calls the model again, until the model answers without calling a tool, the user interrupts, or a limit is hit.

Everything else from Phase 0 holds: the log is the source of truth, the system prompt never changes during a session, and the TUI draws only what the session's events say.

## 2. Data model

### 2.1 Messages

`Part` gains a tool-call variant, and the conversation gains a tool-result message:

```ts
type Part =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; redacted?: boolean }
  | { type: "toolCall"; id: string; name: string; args: Record<string, unknown> };

type ConversationMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; parts: Part[]; native?: NativeMessage }
  | { role: "tool"; callId: string; name: string; content: string; isError: boolean };
```

`StreamRequest` gains `tools: ToolSchema[]`. `StreamEvent` gains `toolcall` — one complete call, emitted as soon as its arguments finish streaming, before the reply ends — and a stop reason of `toolUse`.

### 2.2 Logged events

| Event | When | Why it is logged |
|---|---|---|
| `context.instructions` | Once, before the first user message | `AGENTS.md` files, sent with the first message so the system prompt stays identical across every project |
| `tool.result` | After each tool finishes, in the order the model asked | Model-facing text, UI details, error flag, duration. The conversation cannot be rebuilt without it |
| `permission.decided` | When a call is allowed, denied or approved | Audit trail: which rule or which person decided |
| `mode.changed` | When the permission mode changes | The mode is shown to the model through the environment note |
| `user.shell` | When the user runs `!command` | The command and its output reach the model with the next message |

Transient events, not logged: `tool.started` (the card appears), `tool.progress` (live shell output), `permission.requested` (the approval prompt), `turn.step` (step counter).

Every tool call gets a `tool.result`, even when it was denied, interrupted or failed. A conversation with an unanswered tool call is rejected by every provider, so this rule is enforced in one place, in the loop.

### 2.3 Three-part results

A tool returns:

- **`content`** — the text the model reads. Short, plain, and shaped for the model, for example numbered lines for `read`.
- **`details`** — structured data for the UI: a diff, a line count, an exit code, the todo list. Never sent to the model.
- **`isError`** — whether the model should treat it as a failure.

This keeps tool cards rich without paying tokens for presentation.

## 3. The agent loop

```
user message ─► step ─► model streams ─┬─► text / thinking ─► transcript
                 ▲                     └─► tool call (complete) ─► permission ─► scheduler ─► run
                 │                                                                   │
                 └──── results committed in model order ◄────────────────────────────┘
                       (stop when the model calls no tools)
```

### 3.1 Eager start

A tool call starts as soon as its arguments are complete, while the model is still writing the rest of its reply. With several calls in one reply, the first is often finished by the time the reply ends. The result is still committed in the order the model asked, after the reply is logged, so the log reads as if everything ran afterwards.

### 3.2 Scheduling

Each tool declares a kind:

| Kind | Tools | Rule |
|---|---|---|
| `read` | `read`, `grep`, `glob` | Run in parallel, up to 8 at once |
| `write` | `write`, `edit` | Admitted by path: two writes to different files run together; a second write to the same file waits |
| `exec` | `bash` | Barrier: waits for everything before it, and everything after waits for it |
| `meta` | `todo` | Runs at once; touches no files |

A read waits for an earlier write to the same path, so "edit then read" in one reply sees the edit.

### 3.3 Steering and queueing

A message typed while Fry works is delivered at the next step boundary: after the current tool results are committed and before the next model call. If the turn ends first, it starts the next turn. Esc interrupts the step in flight and drops messages that have not been delivered.

### 3.4 Limits and guards

- **Identical-call guard.** The same tool with the same arguments three times in one turn adds a note to the result asking the model to change approach. Six times ends the turn with a notice.
- **Step cap.** 100 steps per turn by default (`maxSteps` in config). Reaching it ends the turn with a notice; the user can say "continue".
- **Output limit.** If a reply stops at the output limit in the middle of a tool call, the broken call gets an error result telling the model to write smaller pieces, and the loop continues.
- **Retries.** pi-ai retries transient errors with backoff and honours `retry-after` up to 60 seconds. Longer waits fail visibly instead of hanging.

### 3.5 Interrupts

Esc aborts the model stream and every running tool. Shell commands get SIGTERM, then SIGKILL after two seconds. Each unfinished call is logged with an "interrupted by the user" result, so the session can continue normally.

## 4. Tools

Seven tools, always loaded, sorted by name, never changed during a session.

| Tool | Purpose | Key behaviour |
|---|---|---|
| `read` | Read a file | Numbered lines; `offset` and `limit` for large files; 2,000 lines or 50 KB per call; says how to read the rest; refuses binaries; records the file as read |
| `write` | Create or replace a file | Replacing an existing file requires reading it first; creates parent folders; result has line count and a diff |
| `edit` | Replace text in a file | Requires a prior read, and that the file has not changed since. Exact match first, then a match that ignores indentation, trailing spaces and quote styles. The match must be unique unless `replace_all`. On a miss, shows the closest lines |
| `grep` | Search contents | ripgrep; regex, glob filter, case option, `files` / `content` / `count` modes; respects `.gitignore`; 200 matches max |
| `glob` | Find files by pattern | Newest first; respects `.gitignore`; 500 paths max |
| `bash` | Run a shell command | Persistent working directory across calls; 2-minute default timeout, 10 minutes max; `background` runs return a job id and a log file; stdout and stderr merged; output over 30 KB is saved to a file with head and tail shown; live output in the card |
| `todo` | Keep a task list | Replaces the whole list each call: items with `pending`, `in_progress`, `completed`. The TUI pins the latest list |

**Paths.** Relative paths resolve against the session's working directory. Paths outside it are allowed but go through the permission check as outside the workspace.

**Large output.** Any result over its limit is cut with head and tail kept, the full text saved under the session's spill folder, and the path given so the model can `read` or `grep` it.

**Read tracking.** The session remembers the modification time of every file it read or wrote. An `edit` or `write` to a file changed on disk since then is refused with "re-read it first". This prevents edits based on stale content.

**Secrets.** Tool output passes through a redactor before it is logged or sent: values of known API-key variables in the environment and common key formats are replaced with `[redacted]`.

**Moved out of Phase 1:**
- `patch` (the multi-file patch format GPT models are trained on) moves to Phase 4, where OpenAI models are tested. Claude and Gemini do well with `edit`.
- `tool_search` and deferred tools move to Phase 3, where MCP servers bring enough tools to need them. With seven tools there is nothing to defer.

## 5. Permissions

### 5.1 Modes

| Mode | Read tools | Edits in workspace | Shell | Reads outside workspace | Edits outside workspace |
|---|---|---|---|---|---|
| **plan** | allow | deny | read-only commands only | ask | deny |
| **ask** (default) | allow | ask | ask, except read-only commands | ask | ask |
| **auto-edit** | allow | allow | ask, except read-only commands | ask | ask |
| **full** | allow | allow | allow | allow | allow |

Shift+Tab cycles the modes; `--mode` sets one at start. Changing mode never changes the tool list or the system prompt. The model learns the mode from the environment note, and tools refused by the mode return a short explanation.

"Read-only commands" is a fixed list checked per pipeline segment: `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, `which`, `grep`, `rg`, `find` without `-delete` or `-exec`, `git status`, `git diff`, `git log`, `git show`, `git branch`, and similar. Anything with output redirection is not read-only.

### 5.2 Rules

Rules live in `~/.config/fry/config.json` and `.fry/settings.json`. Until workspace trust arrives in Phase 2, a project's `.fry/settings.json` can only tighten permissions: its `deny` and `ask` rules apply, but its `allow` rules and `mode` are ignored with a notice, so a cloned repository cannot grant itself access.

```json
{
  "permissions": {
    "allow": ["bash(pnpm test*)", "bash(git diff*)", "edit(src/**)"],
    "ask":   ["bash(git push*)"],
    "deny":  ["read(.env*)", "bash(curl*)"]
  }
}
```

Order of checks: **hard floors → deny rules → plan-mode limits → ask rules → allow rules → mode default.** Deny wins over everything, hard floors cannot be loosened, and plan mode refuses edits even when an allow rule matches. "Allow for this session" suggests a reusable rule: `pnpm test --watch` becomes `bash(pnpm test*)`, `touch notes.txt` becomes `bash(touch*)`.

### 5.3 Hard floors

Blocked in every mode, including full, with no rule able to allow them:

- Recursive deletion of `/`, the home folder, a top-level system folder, or the workspace or any folder above it
- Formatting disks, writing to block devices, fork bombs
- `chmod`/`chown` recursively on `/` or the home folder
- Writing to `.git/` internals directly (git commands are fine)

### 5.4 Approval prompt

When a call needs approval, the turn pauses on that call and an approval panel replaces the editor:

```
╭─ Fry wants to run a command ─────────────────────────────╮
│ $ pnpm add -D vitest                                     │
│                                                          │
│ › 1. Yes                                                 │
│   2. Yes, and allow "bash(pnpm add*)" for this session   │
│   3. No, and tell Fry what to do instead                 │
╰──────────────────────────────────────────────────────────╯
```

Edits show the diff in the panel. "Allow always" adds a session rule; writing it to the project settings is a later addition. Calls that do not need approval keep running while one waits.

## 6. Project context

- At session start Fry loads `AGENTS.md` from the user config folder, then from the repository root down to the working directory. `CLAUDE.md` is used in a folder that has no `AGENTS.md`.
- The files are logged as `context.instructions` and sent ahead of the first user message, wrapped in `<project-instructions>` tags. The system prompt stays the same for every project, so its cache is shared across sessions.
- Changes to these files during a session are picked up in Phase 2.

## 7. Terminal

**Tool cards.** One line per call, updated in place:

```
 ⠋ bash  pnpm test                                    3.2s
   │ ✓ src/math.test.ts (4)
   │ ✗ src/date.test.ts (1 failed)
 ✓ read  src/date.ts · 84 lines                       12ms
 ✓ edit  src/date.ts · +2 −1                          4ms
   │  41 - const d = new Date(s)
   │  41 + const d = new Date(`${s}T00:00:00Z`)
 ✗ grep  "parseDte" · no matches                      30ms
```

- A spinner while running, then ✓ or ✗ and the duration.
- Shell cards show the last five lines of live output while running, and the exit code at the end.
- Edit and write cards show a coloured diff, up to 12 lines, with the rest counted.
- Errors show their first line in red.

**Todo panel.** Pinned above the editor while any item is unfinished: ✓ done items dimmed, ▸ the current item highlighted, ○ pending. It collapses to one line when the turn ends with everything done.

**Input.**
- `@path` attaches a file: its content goes with the message and counts as read. Tab completes paths.
- `!command` runs a shell command without the model. The output shows in the transcript and goes to the model with the next message.
- Shift+Tab cycles the permission mode; the status line shows it in colour.

**New commands.** `/mode`, `/todos`, `/init` (draft an `AGENTS.md` from the repository).

## 8. Keys and secrets

- `fry auth set <provider>` reads a key without echoing it and stores it; `fry auth list` and `fry auth remove` manage stored keys. Environment variables still win.
- **Storage.** This machine has no system keyring service (`secret-tool` is not installed), so keys go in `~/.config/fry/auth.json` with permissions `0600`. A keyring backend is added when one is available; the file stays as the fallback, as in opencode and pi.
- Fry never reads other agents' credential files.

## 9. System prompt

The prompt grows from "you have no tools" to a short guide to working as a coding agent: read before editing, prefer `edit` to `write`, run tests after changes, use `todo` for work with three or more steps, keep the user informed briefly, and never take destructive actions without asking. Target: system prompt plus all seven tool schemas under 3,000 tokens, checked by a test.

## 10. Code layout

```
packages/core/src/
  tools/types.ts        Tool contract, kinds, context, results
  tools/registry.ts     Sorted, frozen tool list and schemas
  tools/scheduler.ts    Read pool, path admission, exec barrier, ordered commit
  tools/{read,write,edit,grep,glob,bash,todo}.ts
  tools/files.ts        Path resolution, read tracking, binary detection
  tools/spill.ts        Truncation with head and tail, spill files
  tools/redact.ts       Secret redaction
  permissions.ts        Modes, rules, hard floors, read-only command check
  instructions.ts       AGENTS.md discovery
  loop.ts               One turn: steps, eager start, guards, interrupts
packages/providers/src/pi.ts   Tool schemas in, tool calls out, tool results back
packages/tui/src/tools.ts      Tool cards and diffs
packages/tui/src/todos.ts      Pinned todo panel
packages/tui/src/approval.ts   Approval panel
packages/cli/src/auth.ts       `fry auth`
```

## 11. Testing

- **Scripted model.** A test provider replays scripted replies, including tool calls, so the loop, scheduler, guards and interrupts are tested without a network.
- **Tools** against temporary folders: matching rules in `edit`, read-before-edit, spill, the persistent shell directory, timeouts, background jobs.
- **Permissions:** a table of commands and paths against every mode, including every hard floor.
- **TUI** on a headless xterm: cards, diffs, todo panel and approval panel, and replay drawing exactly what the live session drew.
- **Seeded-bug fixture:** a small repository with a failing test. The demo model fixes it with a scripted plan offline; real models fix it with no script.
- **Token budget test** for the system prompt plus tools.

## 12. Delivers

- [ ] Run Claude and Gemini through the build and fix what breaks *(needs a key)*
- [x] Multi-step loop with eager tool start and ordered commit
- [x] Scheduler: parallel reads, path-admitted writes, shell barrier
- [x] Steering at step boundaries; queue when idle
- [x] Identical-call guard, step cap, output-limit notice, interrupts with a result for every call
- [x] `read`, `write`, `edit`, `grep`, `glob`, `bash`, `todo` with three-part results
- [x] Read tracking, spill files, secret redaction
- [x] Modes, rules, hard floors, read-only command check; pending approvals re-judged when the mode changes
- [x] Approval panel with allow once, allow for the session, deny with feedback
- [x] Tool cards, inline diffs, live shell output, pinned todo panel
- [x] `@` mentions, `!` shell mode, Shift+Tab mode cycling, mode in the status line
- [x] `AGENTS.md` and `CLAUDE.md` loading; `/init`
- [x] `fry auth` with a `0600` key file
- [x] Offline demo model that tours a folder with real tool calls

## Result so far (15 Dec 2026)

- **Built by four workers in parallel:** the loop, scheduler, permissions and CLI in the main session; the tools, the terminal UI and the provider in three agents, against contracts fixed first (`events.ts`, `tools/types.ts`, `provider.ts`).
- **202 tests pass:** 32 for the tools, 74 for permissions and command analysis, 20 for the loop, 48 for the terminal UI, 13 for the provider, and an end-to-end test in which a scripted model fixes the seeded bug with the real tools and the project's own test run.
- **The real binary in a pseudo-terminal:** the demo tour runs six tool calls over four steps; `!` shell mode and Shift+Tab work; zero screen clears; every frame synchronised; `fry replay` draws the same cards.
- **Size:** system prompt plus the seven tool schemas is about 1,400 tokens, under the 3,000 target.

**Follow-ups done (15 Dec 2026, after Phase 2 merged):**
- **ripgrep is bundled** through `@vscode/ripgrep` (MIT; ripgrep 15). `grep` and `glob` work with nothing installed. `FRY_RG` or a system `rg` can still be used.
- **`@path` attachments count as reads** when the whole file was attached, so the model can edit them straight away.
- **`!` commands stream their output** in a live card and stop on Esc; the result shows "interrupted" or "timed out" rather than an exit code.
- **Every turn logs `turn.ended`** with its reason. A turn that stops before the model answers (interrupted during tools, step limit, budget, repeated calls) still gets its summary line, live and in replay.
- **Invalid JSON arguments** from a model now get a clear error naming the problem, instead of arriving as `{}`.

**Open:**
- **Real models.** Claude and Gemini have not been run through the loop. pi-ai sends a tool result followed by a typed message as two user turns; both APIs document accepting that, but it is unverified.

## 13. Done when

- Fry fixes the seeded bug without help, on both Claude and Gemini.
- System prompt plus tools stay under 3,000 tokens.
- Every hard-floor command is blocked in every mode, including full.
- Interrupting during a tool run leaves a session that resumes and continues without errors.
