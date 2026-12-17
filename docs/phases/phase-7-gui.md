# Phase 7 — GUI

**Status:** built, 17 Dec 2026. Section 15 has the result and where the build differs from this design; section 14 lists what moves to 7b.

**Goal:** a desktop and web client that can do everything the terminal can, on the same sessions.

**Depends on:**
- The event protocol (Phase 0): `LoggedEvent` and `TransientEvent` are the only way a surface learns what a session did.
- The worker host (Phase 4): sessions opened in any folder, as if `fry` had been started there.
- Workflows, manager mode and the task board (Phases 3–4).
- The ACP server (Phase 4), for the VS Code extension.
- The security work of Phase 6: approvals, auto mode, trust and the config watch apply to the GUI unchanged.

---

## 1. What this phase adds

| Area | What the user gets | Built on |
|---|---|---|
| **`fry serve`** | A local web server for the GUI. It listens on 127.0.0.1, is protected by a random token, and can open sessions in any folder | The worker host |
| **Web client** | Chat with streaming Markdown and thinking, tool cards with diffs and live output, approvals, the todo panel, the subagent tree, the status bar with context, cache and cost. Also model, mode and effort pickers, every slash command, queueing, interrupt, `!` commands, undo, redo and rewind | The event stream |
| **Sessions in any folder** | A sidebar of recent sessions across folders, search, new session in a chosen folder, resume | The event log |
| **One writer per session** | A session is open for writing in one Fry process at a time. Opening it elsewhere shows it read-only and follows it live | A lease in the event log |
| **Remote control** | `/remote` in the terminal serves the running session to a browser. Both drive the same session at once, and everything typed or approved in one shows in the other | The same server, hosted by the TUI |
| **Task board** | A kanban board of manager-mode tasks across runs and agents: planned, working, checking, passed, merged, failed | `TaskBoard` |
| **Workflows** | A list of workflows to run with inputs, a live run viewer drawn as a step graph, and an editor with live validation and a graph preview | The workflow engine and schema |
| **Desktop app** | `fry gui` opens the client in its own window (Chrome, Chromium or Edge app mode), or the default browser. The client can also be installed as an app from the browser | `fry serve` |
| **VS Code extension** | Fry in a VS Code side panel. It talks to `fry acp`, so it is an ACP client like Zed | The ACP server |

Four rules shape the design:

1. **The GUI is a client, not a second core.**
   - Everything it shows comes from the session's events. The server adds no state that the TUI does not have.
   - Commands run the same core functions the TUI runs: the same `Session` methods, report formatters, workflow launcher and task board.
2. **No new way in.**
   - The server listens on 127.0.0.1 unless told otherwise.
   - Every request needs the token.
   - A page from another site cannot use it, even from the same machine.
   - Approvals, auto mode, trust and the sandbox are not changed by which surface asked.
3. **No build step beyond `tsc`, no new runtime dependency.**
   - The client is TypeScript compiled to ES modules and served as files.
   - It draws with the DOM directly: no framework, no bundler.
   - Markdown is rendered into DOM nodes, never through `innerHTML`, so model output cannot run script in the page that can run commands.
4. **Same sessions everywhere.**
   - A session started in one surface opens in any other.
   - A session never has two writers.

---

## 2. Architecture

```
                 ┌──────────── browser / app window / phone ────────────┐
                 │  web client (packages/web)                           │
                 └───────────┬──────────────────────────▲───────────────┘
                     JSON POST /api/…            SSE /api/sessions/:id/events
                 ┌───────────▼──────────────────────────┴───────────────┐
                 │  GuiServer (packages/cli/src/serve)                  │
                 │   auth · routes · live-session registry · commands   │
                 └───────┬───────────────────────────┬──────────────────┘
               hosted by │ fry serve / fry gui       │ hosted by the TUI (/remote)
                 ┌───────▼───────┐           ┌───────▼────────┐
                 │  WorkerHost   │           │ the TUI's own  │
                 │  open/resume  │           │ live Session   │
                 └───────┬───────┘           └───────┬────────┘
                         └────────── Session ────────┘── EventLog (SQLite, leases)
```

### 2.1 The server

`GuiServer` is one class. It is hosted in one of two places.

**`fry serve`** (`fry gui` = serve, then open a window) is a long-running process.
- It opens sessions through the worker host, so each folder gets its own config, trust, extensions, sandbox and checkpoints, exactly as `fry` started there would.
- It keeps a registry of live sessions. A session stays open while a browser tab is attached, or while it is busy. It closes 10 minutes after the last tab leaves and the session is idle.

**The TUI** hosts it for `/remote`. The registry then holds only the TUI's own session, and the browser drives that same `Session` object. Opening other sessions from that browser is not offered, because the TUI owns one session at a time.

The protocol is HTTP with Server-Sent Events, not WebSocket.
- Events flow one way, server to browser: SSE gives that, with automatic reconnect and `Last-Event-ID`, and needs no extra library.
- Commands are ordinary `POST` requests with JSON bodies, which also makes them easy to test and to call from scripts.

### 2.2 Event stream

`GET /api/sessions/:id/events?after=<seq>` is an SSE stream.

1. **History first.** The server sends every logged event after `after`, as `event: logged` with `id: <seq>`.
2. **Then a snapshot.** One `event: state` with what is not in the log:
   - busy, the queue, pending approvals, the todo list;
   - mode, model, effort, budget;
   - the rules allowed this session;
   - whether the viewer can write.
3. **Then live events.**
   - Logged events keep their seq as the SSE id.
   - Transient events (`assistant.delta`, `tool.progress`, `permission.requested`…) have no id. They are only meaningful live.
   - When the browser reconnects, it sends `Last-Event-ID`. It gets the logged events it missed and a fresh snapshot, then live events again.
4. **Housekeeping.**
   - A heartbeat comment every 15 s keeps proxies from closing the stream.
   - `session.switched` (handoff or undoing one) tells the browser to follow the new id.

Deltas are batched: text deltas within 30 ms go out as one event. The browser handles them in `requestAnimationFrame`.

### 2.3 Routes

All routes are under `/api`, and all need the token (§3).

| Route | What it does |
|---|---|
| `GET /api/info` | Version, host kind (`serve` or `remote`), default folder, the user's theme, whether opening sessions is allowed |
| `GET /api/sessions?cwd=&q=&limit=` | Recent top-level sessions, or a full-text search |
| `POST /api/sessions` `{cwd, model?, mode?}` | Open a new session in a folder. It must exist and be a folder; untrusted folders open as they would in the terminal |
| `POST /api/sessions/:id/open` | Resume a session. If another process holds it, the answer says so and the session opens read-only (§4) |
| `GET /api/sessions/:id/events` | The stream (§2.2) |
| `POST /api/sessions/:id/prompt` `{text}` | Send or queue a message. Text starting with `/` is a command (§6); `!` runs a shell command, as in the TUI |
| `POST /api/sessions/:id/abort` | Interrupt |
| `POST /api/sessions/:id/respond` `{callId, decision, feedback?}` | Answer an approval: `allow`, `allow-session`, `deny`, or an agent's option id |
| `POST /api/sessions/:id/settings` `{mode?, model?, effort?, budget?}` | Change what the pickers change |
| `POST /api/sessions/:id/command` `{name, args}` | Run a command (§6). Returns `{text?, open?, picker?}` |
| `GET /api/sessions/:id/rewind-points` | The user messages to rewind to |
| `POST /api/sessions/:id/close` | Leave the session (closes it when nothing else is attached and it is idle) |
| `GET /api/models` | Models and agents for the picker, marked ready or not |
| `GET /api/board?cwd=` | The task board (§7) |
| `GET /api/workflows?cwd=` · `POST /api/workflows/run` · `POST /api/workflows/validate` · `PUT /api/workflows/file` | Workflows (§8) |
| `GET /api/folders?path=` | Folders under a path, for the new-session folder picker (names only) |

Errors are JSON `{error}` with a 4xx or 5xx status. Nothing in an answer contains an API key or a token.

---

## 3. Security of the server

The server can do anything the user can do in Fry. Running commands still goes through approvals. Its protection is that only the user's own browser can reach it.

**Where it listens.**
- 127.0.0.1 on a free port (or `--port`).
- `--host <addr>` listens elsewhere, for a phone on the same network. It prints a warning that the traffic is plain HTTP and that anyone on the network who sees the link can control Fry. The recommended way to reach it from elsewhere is an SSH tunnel or a private network such as Tailscale.

**The token.**
- 32 random bytes per server, shown only in the link that `fry serve` prints and `fry gui` opens: `http://127.0.0.1:PORT/#k=<token>`.
- The token is in the fragment, so it is never sent in a request line, never logged by a proxy, and never in a `Referer`.
- The page sends it once to `POST /api/login`, gets an `HttpOnly; SameSite=Strict; Path=/` cookie, and removes the fragment from the address bar.
- Scripts may send `Authorization: Bearer <token>` instead.
- `fry serve` writes the link to `<data>/serve.json` (mode 0600) so that `fry gui` can open a second window on a running server. That file is deleted when the server exits.

**Every request is checked.**
- **Host header:** it must be the address and port the server listens on (or `localhost:<port>`). This stops DNS-rebinding pages, whose requests carry their own host name.
- **Origin:** a `POST`, `PUT` or `DELETE` must carry an `Origin` equal to the server's own. A page on another site gets 403 even if the browser would send the cookie.
- **Token:** the cookie or bearer token is compared in constant time.
- **Limits:** bodies are limited to 1 MB and must be `application/json`.

**Headers on every page.**
- `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`.
- `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- Static files are served only from the client's own folder. Paths are resolved and checked to stay inside it.

**Model output is text.**
- The Markdown renderer builds DOM nodes with `textContent`.
- Links are made only for `http:`, `https:` and `mailto:` URLs, open in a new tab with `rel="noopener noreferrer"`, and show their target on hover.
- Images in Markdown are shown as links, never loaded: a loaded image would be a way to send data out.

**Approvals are the same as in the TUI.**
- The same request, title and detail.
- The buttons ignore clicks for the approval delay after they appear (`approvalDelayMs`, 400 ms by default), so a click meant for something else does not approve.
- "Allow for this session" shows the rule it adds.

**What the GUI can't change.**
- It cannot change trust: `fry trust` stays a terminal command on purpose (Phase 6 §9).
- It cannot set up or change the gateway's owner.

---

## 4. One writer per session

Today, two Fry processes can both open the same session. Each appends events with its own idea of the next seq, and the second write fails on the primary key. The GUI makes this likely, so sessions get a lease.

**The lease table.**
- A new table, `session_leases(session_id PRIMARY KEY, holder, pid, host, heartbeat_at)`, in the same database.
- `holder` is a random id for this `Session` object.
- `Session.create` and `Session.resume` take the lease, and `close()` drops it.
- A heartbeat every 10 s (unref'd) keeps it fresh.

**When a lease can be taken.**
- When nobody holds it.
- When it is stale: no heartbeat for 30 s, or the holder's pid is gone on this host.
- Otherwise `Session.resume` throws `SessionBusyError` with the holder's pid.
- A `Session` object in the same process takes the lease over instead of being refused. One process is one writer: its surfaces (the TUI, `/remote`, the server's registry of live sessions) share one `Session` object per session, and a handoff or a reopen inside the process must not lock itself out.
- Subagent and handoff sessions get leases like any other.

**What each surface does when a session is busy.**
- The TUI's `fry -r <id>` and `/sessions` say the session is open in another Fry (pid N) and do not open it.
- `fry serve` opens a **follower** instead.
  - It reads the log and sends new logged events every 500 ms.
  - Input is disabled, with a banner: "Open in another Fry (pid N). Watching only."
  - When the lease frees up, the banner offers "Take over", which resumes the session for writing.

---

## 5. The web client

`packages/web` is TypeScript compiled by `tsc` to ES modules in `packages/web/public/js`, beside `index.html`, `app.css` and `manifest.webmanifest`. `fry serve` serves `public`. It is part of the release tarball.

### 5.1 Layout

```
┌──────────────┬───────────────────────────────────────────────┬──────────────┐
│ Fry   ＋ New │ fry · ~/src/app            claude-sonnet · ask │ Todos        │
│ ⌕ search     ├───────────────────────────────────────────────┤ ☑ read code  │
│ Today        │ › fix the flaky test                          │ ◐ fix it     │
│ ● fix flaky… │ I'll look at the test first.                  │ ○ run tests  │
│   add retry  │ ┌ read  src/http.test.ts ············ 0.1s ┐  │              │
│ Yesterday    │ └──────────────────────────────────────────┘  │ Agents       │
│   …          │ ┌ edit  src/http.ts  +3 −1 ··········· ┐      │ └ explore ✓  │
│              │ │ - retry(1)                           │      │              │
│ Board        │ │ + retry(3, backoff)                  │      │ Context      │
│ Workflows    │ └──────────────────────────────────────┘      │ 41k · 93% $  │
│              │ ┌ 🔐 bash  pnpm test           [Allow][…] ┐  │              │
│ ⚙            │ ├───────────────────────────────────────────────┤              │
│              │ │ Message Fry…  (/ for commands, ! for shell) │ │              │
│              │ └ ask · sonnet · medium · 41k ctx · $0.12 ────┘ │              │
└──────────────┴───────────────────────────────────────────────┴──────────────┘
```

**The three panes.**
- **Sidebar:** sessions grouped by day, with each one's folder. Below them are the Board and Workflows views and settings.
- **Middle:** the transcript, with the composer and status bar under it.
- **Right panel:** todos, the subagent tree, and context and cost.

**On a narrow screen (under 900 px)**, the sidebar and right panel fold into drawers. This is what a phone sees for remote control.

### 5.2 Transcript

It is drawn from events, the same way as `packages/tui/src/transcript.ts`.

**Messages.**
- User messages show as they are.
- Assistant text is rendered as Markdown (§5.4).
- Thinking is a collapsed block with its duration. It opens on click, or always, with the thinking toggle.
- Queued messages show greyed under the transcript, and can be removed until they are sent.

**Tool cards** are one per call, keyed by `callId`. Each starts at `tool.started` (or `tool.pending`), shows live output from `tool.progress`, and settles at `tool.result`.
- **read, grep, glob, ls:** a one-line summary; the output opens on click.
- **edit and write:** the diff from `details.diff`, in coloured lines with line numbers. Long diffs fold after 40 lines.
- **bash:** the command, live output (the last 200 lines, ANSI colours rendered), then the exit status and duration. Failed commands open by default.
- **task (subagents):** a card with the agent name and its own steps, expandable inline. It also shows in the subagent tree.
- **Agent backends' tools (`agent.tool`):** shown the same way, from their `content` (text or diff).
- **Permission decisions:** shown as a small badge on the card ("allowed by rule `bash(pnpm test*)`", "guardian: allowed, low risk").

**Other items.**
- Notices, hook messages, budget warnings and model fallbacks are inline notes in the transcript.
- `!` commands are cards like bash cards, marked as run by you.
- Workflow results are cards that open the run viewer.

### 5.3 Approvals

A pending approval is a card fixed above the composer, not lost in the scroll. It shows:
- the tool, a verbatim title and detail (a diff for edits);
- the guardian's reason in auto mode;
- buttons for Allow, Allow for this session (with the rule), Deny, and Deny with feedback.

Keys: `y`, `a`, `n` and `f` work when the composer is empty, as in the TUI.

An agent backend's request shows that agent's own options. Several requests stack in order.

The page title gets a "●" while Fry waits, and a desktop notification is sent if the page allowed it and is hidden.

### 5.4 Markdown

A small renderer (`packages/web/src/markdown.ts`), written for chat output rather than as a general parser.

**What it renders.**
- Block elements: headings, paragraphs, block quotes, ordered, unordered and task lists, fenced code with the language shown, GFM tables, and horizontal rules.
- Inline elements: inline code, bold, italic, strike-through, links and autolinks.

**Safety and streaming.**
- It builds DOM nodes only. There is no HTML passthrough: `<b>` shows as text.
- During streaming, the last block is re-rendered on each frame, and blocks before it are kept.
- Code blocks get a Copy button. No syntax highlighting in this phase (§14).

### 5.5 Status bar, pickers, themes

**The status bar** under the composer shows mode, model (and the agent's reported model), effort, context tokens and share, cache-hit share, cost, budget and sandbox state. It uses the same numbers as the TUI's `sessionStats` and `contextReport`.

**Clicking the status bar.**
- **Mode** opens a menu. Shift+Tab cycles modes, in the same order as the TUI.
- **Model** opens the model picker, the same lists as `/model`. Each entry is marked ready or not, with what a model that is not ready needs.
- **Effort** opens a menu.

**Themes.**
- **Fry dark, Fry light and high-contrast:** CSS variable sets that follow the TUI's built-in themes.
- **Default:** follows the system's light or dark setting.
- **The user's theme:** if `theme` names one of the user's own TUI themes, its colours are used.
- **Plain** drops colour from the transcript.

### 5.6 Keyboard

| Key | Action |
|---|---|
| Enter / Shift+Enter | Send / new line |
| Esc | Interrupt while busy; close a menu |
| Shift+Tab | Next mode |
| Ctrl+K | Command palette (every command, session and workflow) |
| Ctrl+P / Ctrl+N | Previous / next sent message, when the cursor is on the first or last line |
| Ctrl+T | Show or hide thinking |
| Ctrl+/ | Focus the composer |
| `/` | Command menu, filtered as you type |
| y / a / n / f | Answer the top approval when the composer is empty |

---

## 6. Commands: what the TUI can do, the GUI can do

**Where they run.** Commands run on the server through one module, `packages/cli/src/serve/commands.ts`.
- Text reports reuse the TUI's pure formatters, which are exported from `@fry/tui` for this.
- Pickers return a list for the client to show.
- Prompt templates and skills (`/name`) expand on the server, as in the TUI.

| TUI | GUI |
|---|---|
| typing, Enter, queueing, Esc | Composer, same keys |
| `!command` | Same, in the composer |
| Shift+Tab, `/mode` | Mode menu, Shift+Tab |
| `/model`, model picker, agent models | Model picker with the same sections. Installing an agent runs its install command on the server and streams the output into a dialog. An agent's own login needs a terminal: the dialog shows the command to run |
| Saving an API key in `/model` | A password field in the picker. The key goes to the server and is saved the same way; it is never shown again |
| `/effort`, `/thinking` | Effort menu, thinking toggle |
| `/new`, `/sessions`, `-c`, `-r` | Sidebar, New, search |
| `/undo`, `/redo`, `/rewind` | Commands; Rewind opens a list of your messages with "files", "conversation" or both |
| `/compact [focus]`, `/handoff`, `/back` | Commands |
| `/context`, `/cache`, `/stats`, `/usage`, `/budget` | Reports in a side sheet; `/budget` sets limits |
| `/todos` | The right panel |
| `/agents`, `/extensions`, `/doctor`, `/keys`, `/help` | Reports. `/keys` lists the GUI's keys |
| `/theme` | Theme menu, saved as `"theme"` like the TUI |
| `/memory`, `/remember` | The memory sheet: view, add, remove |
| `/workflow` | The Workflows view (§8). `/workflow <name> key=value …` and `/workflow resume <run-id>` start a run, as in the TUI |
| `/delegate`, `/goal` | Commands. The run opens in the run viewer, and tasks appear on the board |
| `/gateway` | Gateway status. Pairing requests can be approved from the computer's own GUI, as with `fry gateway approve`, but only when the GUI is on 127.0.0.1 |
| `/init`, custom commands, skills | Same, as `/name` |
| `/exit` | Close the session |

Two things stay in the terminal:
- `fry trust`;
- an agent's interactive login.

---

## 7. Task board

**Source.** The board is built from `TaskBoard.fromLog` over the folder's manager runs from the last 7 days.

**Columns.** Planned, Working, Checking, Passed, Merged, Failed. Stopped runs' tasks show in their last column, marked stopped.

**Cards.** Each shows:
- the task id and title;
- the agent;
- the current tool;
- elapsed time and cost;
- the first reason for failing.

**Updates.** A card updates live while its run is open in this server. Other runs refresh every 5 s from the log.

**Actions.**
- Open the run in the run viewer.
- Open the task's worker session.
- Show the worktree diff of a passed task.
- Resume a stopped run (`/delegate --resume`).

Merging stays inside the manager workflow, which asks for approval as its own step. The board does not merge by itself.

---

## 8. Workflows

**List.** Workflows found for the folder, with their source (built-in, user, project). Project scripts that a session changed are marked "waiting for `fry trust`" (Phase 6 config watch).

**Run.**
- A form built from the workflow's declared inputs.
- Running it starts the workflow in the server through the same launcher the TUI uses, tied to the chosen session's model and mode. The run viewer opens.

**Run viewer.**
- The run's steps, drawn as a graph:
  - each step a box;
  - loops and parallel groups as nested boxes;
  - status colours and durations.
- Clicking an agent step opens its child session read-only.
- The run's cost and status are at the top, with a Stop button.
- It is drawn from `workflow.step` events, so finished runs show the same way.

**Editor.**
- For YAML workflows: a text editor (a `<textarea>` with line numbers and tab handling) beside a live graph preview.
- Every pause in typing sends the text to `POST /api/workflows/validate`. That runs the same `parseWorkflow` and template checks as `fry workflow check`, and errors show with line numbers.
- Saving writes to `.fry/workflows/<name>.yaml` in the project, or to the user's workflows folder. The path is chosen from a fixed list, never typed.
- Script workflows (`.mjs`) are shown read-only: running code from the browser's editor is not offered.

---

## 9. Remote control from the terminal

`/remote` in the TUI starts a `GuiServer` hosted by the TUI.

**Starting it.**
- It listens on 127.0.0.1 by default. `/remote --host <addr>` listens elsewhere, with the same warning as `fry serve`.
- The TUI prints the link and a QR code (drawn with block characters), so a phone on the same network or tunnel can open it.

**While it runs.**
- The browser and the terminal drive the same `Session`.
- A message typed in either shows in both, because both draw from the session's events.
- An approval can be answered in either. The first answer wins, and the other side's card closes on `permission.resolved`.
- The TUI's status line shows "remote: 1 viewer".

**Stopping it.** `/remote off` stops the server. Quitting the TUI stops it too.

**Limits.**
- A workflow or `/delegate` run started in the terminal runs in the terminal. The browser sees its messages and approvals in the session, but its run viewer and the board show only runs the server started.
- Switching session in the terminal (`/new`, `/sessions`) moves the browsers to the new session.

---

## 10. Desktop app

`fry gui [folder]` starts `fry serve` in the background (or reuses the running one via `serve.json`) and opens the link.
- **Opening a window:** it looks for Chrome, Chromium, Brave or Edge and opens the link with `--app=<url>`, which gives a window with no browser bar. The browser keeps its own profile for the window. Otherwise it uses the default browser (`xdg-open`, `open`, `start`).
- **Installing:** the client has a web app manifest and icons, so the browser can install it as an app with its own launcher entry.
- **Closing:** closing the window does not stop the server. `fry serve stop` does.

---

## 11. VS Code extension

`packages/vscode` is an extension that adds a Fry view to the side bar. It talks to Fry over ACP, the way Zed does, so it needs nothing from the GUI server.

**How it runs.**
- It starts `fry acp` (the path is configurable) in the workspace folder.
- It uses the ACP client SDK, already a dependency.
- The view is a webview with the chat:
  - messages and Markdown, using the web client's renderer;
  - tool cards from ACP `tool_call` updates, with diffs;
  - the plan as a todo list.
- The mode is chosen from what the ACP session offers. Fry's ACP server offers modes but not models, so the model comes from the `fry.model` setting, passed as `fry acp --model`.

**Approvals.** ACP `request_permission` shows as a card in the view. When the view is hidden, a VS Code notification asks with the same options.

**Files.** Fry's ACP server does not call `fs/read_text_file` or `fs/write_text_file`: its tools read and write the disk, as in the terminal. The extension says so (`clientCapabilities.fs` false), so edits not yet saved in VS Code are not seen. Routing Fry's file tools through the client is 7b.

**Packaging.** It builds with `tsc`: the extension host code (`out/`, CommonJS entry, ES module client loaded with `import()`), and the webview (`media/out/`) with the web client's `md.ts`, `ansi.ts` and `dom.ts` compiled in. `scripts/package-vscode.mjs` makes a `.vsix` without `vsce`: a `pnpm deploy` with a flat `node_modules`, the manifest and content-types files, zipped. Publishing to the Marketplace is left to the user.

---

## 12. Checks

**Automated**

*Server:*
- **Auth.** No token: 401. A wrong `Host`: 421. Another `Origin` on POST: 403. A bearer token works. The login cookie works and is `HttpOnly; SameSite=Strict`.
- **Static files.** A path escaping the folder: 404.
- **History.** Opening a scripted-model session over HTTP, sending a prompt and reading the SSE stream gives the logged events in order, the snapshot, deltas and `turn.ended`. Reconnecting with `Last-Event-ID` gives only what was missed.
- **Approvals.** A tool call that asks shows `permission.requested`. Answering through `/respond` runs it. An approval answered in the TUI-hosted server closes on both sides.

*Sessions:*
- **Leases.** A second `Session.resume` of an open session throws `SessionBusyError`. A stale lease (dead pid, old heartbeat) is taken over. `close()` frees it. The server opens a busy session as a follower and streams events written by the other process.
- **Commands.** Every row of §6 runs through `/api/sessions/:id/command` against a scripted session and returns text or a picker.
- **Board and workflows.** The board's columns from a recorded manager run. Validating a bad workflow gives errors with lines. Saving writes only to the allowed paths.

*Client:*
- **Markdown.** Each construct renders. Raw HTML stays text. `javascript:` links are not links. Images are not loaded. 10k random strings never throw.
- **Transcript reducer.** Events in, view model out: cards, diffs, approvals, todos, the subagent tree, queued messages. The client's state logic is plain TypeScript, tested in Node without a browser.

*VS Code extension:* the ACP update-to-view-model mapping is tested in Node, and the extension's client is driven against Fry's ACP agent in process (a permission answered from the card) and against a real `fry acp` process on the demo model.

**By hand, in a real browser**
- `fry gui` opens a window. A session runs with a real agent backend: streaming, a tool card, an edit diff, an approval answered, the mode changed, interrupt.
- A session started in the TUI is opened in the GUI and continued, and the reverse. A session open in the TUI is shown read-only in the GUI.
- `/remote` in the TUI: the same session is driven from the browser, and a message typed in each shows in both.
- The phone width layout, in the browser's device mode.
- The VS Code extension in VS Code with a separate user-data folder: a prompt, a tool card, an approval.

**Measured**
- Time from `fry gui` to an interactive page.
- The size of the client (it should stay small without a bundler).
- Event-to-paint latency while streaming.

---

## 13. Build order

1. Session leases in the log, and `SessionBusyError` in the TUI and the worker.
2. `GuiServer`: auth, static files, sessions, the event stream, prompt, abort and respond. Tests.
3. The web client: the state reducer and Markdown (tested in Node), then the layout, transcript, tool cards, approvals, composer, status bar and pickers.
4. Commands (§6) and the report formatters exported from `@fry/tui`.
5. `fry serve`, `fry gui`, and `serve.json`.
6. Follower mode.
7. The task board, the workflows list and run, the run viewer, then the editor.
8. `/remote` in the TUI.
9. The VS Code extension.
10. Docs: a user page for the GUI, the README, and this doc's result section.

---

## 14. Moved to 7b

| What | Why |
|---|---|
| A native desktop shell (Electron or Tauri), tray icon, global shortcut | An app-mode browser window gives the same client without a second runtime to ship and update |
| Drag-and-drop workflow editing | The text editor with a live graph covers editing. Drag and drop needs a layout engine and a way back from graph to YAML that keeps comments |
| Syntax highlighting in code blocks and diffs | Needs a highlighter. A small one may come with the editor work |
| Several sessions side by side in one window | One session per tab works. Split view needs layout work |
| Publishing the VS Code extension to the Marketplace | Needs the user's publisher account |
| VS Code: past sessions, the model picker, slash commands, files through the editor | Fry's ACP server would need `session/list` paging in the view, model options, `available_commands_update` and client fs calls |
| TLS for `--host` | Use an SSH tunnel or Tailscale for now |
| The TUI attaching to `fry serve` sessions (instead of follower mode) | Needs a client for the server's protocol in the TUI. Follower mode and `/remote` cover the cases so far |

---

## 15. Result

Built on 17 Dec 2026 in the order of §13.

**What was built.**
- **Leases** in the event log (schema version 3), `SessionBusyError`, and a follower that polls the log for a session another process writes.
- **`GuiServer`** in `packages/cli/src/serve`: auth, static files, sessions, the SSE stream with `Last-Event-ID`, prompts, interrupts, approvals, commands, the board, workflows and runs, memory and the gateway sheet. No new runtime dependency.
- **The web client** in `packages/web`: plain DOM, hash routes, the transcript reducer (shared logic tested in Node), Markdown without `innerHTML`, the composer, approvals, the status bar, pickers, the palette, themes, the board, the workflow list, run viewer and editor, and the narrow layout.
- **`fry serve`, `fry gui` and `serve.json`.**
- **`/remote`** in the TUI, with a QR code drawn by a small encoder (`packages/tui/src/qr.ts`, byte mode, levels L and M).
- **The VS Code extension** in `packages/vscode` and `scripts/package-vscode.mjs`.

**Where the build differs from the design.**
- Leases: a second `Session` in the same process takes the lease over (§4).
- The compiled client lives in `public/js`, not `dist` (§5).
- The GUI lets go of a session when the user leaves it for another session or the welcome page, unless the session is working or running a command or a workflow. The board, workflow and run views keep the open session behind them.
- Runs started in the terminal are not in the `/remote` browser's run viewer (§9).
- The extension does not route files through VS Code, and takes its model from a setting (§11).
- The QR encoder masks the remainder modules of versions 2–6, which the reference algorithm leaves as is. Readers ignore them. The tests compare with `qrencode`'s output under its own mask and skip those modules.

**Checks.**
- Automated: the server (auth, Host and Origin, static paths, history and reconnect, approvals, commands, board, workflow validation and saving, `/remote`), leases, the web client's Markdown, ANSI and transcript reducer driven by a real `Session`, the QR encoder against `qrencode`, the TUI's `/remote`, and the extension (above). All pass with the rest of the suite.
- In a real browser (the app's built-in Chromium), on the demo model: sign-in and the token removed from the address; 401 without the cookie; a new session from the folder picker; streaming Markdown, tables, code and tool cards; a `!` command; `/` suggestions; the `/usage` sheet; the model picker, mode menu, palette and theme picker; the light theme; a follower banner while another process held the lease, then Take over; `fry -r` refused while the GUI held the session; a workflow run in the run viewer; the editor's validation; a saved workflow with an approval gate answered from its card; the 375 × 812 phone layout. No console errors.
- The extension's webview drawn in the same browser with a stand-in for VS Code's API (tool cards, a diff, the plan, an approval card whose button posts the answer). The `.vsix` installed into a throwaway VS Code profile.

**Not checked yet.**
- A session on a real model or agent backend in the GUI (the demo model only so far), as for Phases 1–6.
- `fry gui` opening its app window on a desktop.
- The extension running inside VS Code.
- `/remote` from a phone on the network.

**Measured.**
| What | Result |
|---|---|
| Client size (HTML, CSS, JS, manifest, icon) | 184 KB, 44 KB gzipped, no bundler |
| `fry serve` start to its link printed (demo model) | about 350 ms |
| Then sign-in, page, CSS, client and `/api/info` | about 45 ms on loopback |
| Extension code (host and webview) | 40 KB; the `.vsix` is 2.4 MB, nearly all the ACP SDK and zod |

Event-to-paint latency was not measured with a tool; deltas are drawn in the next animation frame, and streaming looked smooth in the checks above.
