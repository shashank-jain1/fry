# Fry — build plan

*Working name, taken from the project folder. Drafted 15 Dec 2026.*

Fry is one agent core with many front ends: a coding agent in the terminal first, then a personal assistant reachable from chat apps, then a GUI. This plan is based on reading the source of opencode v2, Hermes Agent and the DeepSeek Harness, a docs-based teardown of Claude Code, and a survey of fourteen other harnesses.

## 1. Design principles

1. **The prompt cache is an invariant.** Every feature is designed so the request prefix stays byte-stable. This is the single biggest lever on both cost and speed; the best harnesses read 90–98% of input tokens from cache.
2. **Small by default, everything else on demand.** A short system prompt, about eight always-loaded tools, and deferred loading for the rest.
3. **Everything the model sees is logged.** One append-only event log per session drives resume, fork, rewind, stats, crash recovery and every UI.
4. **Safe enough to leave alone.** OS sandbox on by default, so autonomy does not depend on permission prompts.
5. **One protocol, many surfaces.** TUI, headless, chat gateway and the later GUI are all clients of the same event stream.
6. **Show the work.** Tool calls, todos, subagents, tokens, cost and cache hits are always visible.

## 2. What each harness taught us

| Harness | Take | Avoid |
|---|---|---|
| **opencode v2** (MIT, TypeScript) | Event-sourced sessions that reload history each step; durable inbox with *steer* and *queue* delivery; tools that start while the model is still streaming; three-part tool results (machine / model / UI); instruction changes appended as updates instead of rewriting the prompt; background-precomputed compaction; git-snapshot undo; per-model edit tool (patch for GPT, string-replace for others); the "Claude Agent" provider pattern | Mandatory password-protected daemon; allow-all defaults with no sandbox; no loop detection; LSP and todos dropped in the rewrite |
| **Hermes Agent** (MIT, Python) | Gateway daemon with a uniform platform adapter; per-chat session keys; pairing codes; approvals as chat buttons; cron with platform delivery and a `[SILENT]` marker; frozen-snapshot memory; post-turn background review that writes skills and memory; `execute_code` scripts that call tools over RPC; path-reservation parallelism; approval floors that "yolo" cannot override; one command registry feeding every surface | 1.3M lines and docs that drift from code; auxiliary tasks defaulting to the expensive model; host shell as the default backend; huge unvetted plugin catalog |
| **DeepSeek Harness** (MIT, TypeScript) | Append-only prompt evolution; volatile state in a diffed user-role snapshot; modes never change the tool list; compaction request built as a strict prefix of the live conversation; barrier/pool tool scheduling; per-component "token effect / cache effect" notes; fail-closed sandbox probing | ~300 packages; no TUI; no cost display; no file rollback; session logs uploaded to the vendor by default |
| **Claude Code** (proprietary — designs only) | Plan mode as tools; deferred tool search; read-before-edit; spill-to-file; subagents and forks that share the parent cache; hook events with exit-code semantics; skills with progressive disclosure; deny-first rules; classifier-based auto mode; queued mid-turn messages; workflow scripts | High token use per task; sandbox off by default; single vendor |
| **Others** | *Codex*: sandbox on by default, app-server protocol. *pi*: four-tool core, sub-1,000-token prompt, hot-reloadable extensions. *Droid*: two initial tools with the rest deferred, loop guards at 3 and 6 repeats, script mode. *Aider*: repo map, architect/editor split. *Amp*: oracle subagent, handoff. *Crush*: terminal polish. *OpenClaw*: proactive assistant | *OpenClaw*: runaway cost from heartbeat polling, malicious marketplace skills |

## 3. Architecture

```
 Surfaces      TUI    headless/SDK    ACP server    Gateway (Telegram, Discord, Slack…)    GUI (later)
                 \         |              |               |                                  /
 Protocol        ───────────── typed event stream + JSON-RPC (in-process or socket) ─────────
                                           |
 Core          Session runner ── Context engine ── Tool pipeline ── Policy + sandbox
                     |                  |                |
 Storage        Event log (SQLite) · spill files · snapshots (shadow git) · memory · skills
                     |
 Backends      Model providers (API keys, OAuth)   |   Agent backends (Claude Agent, Codex, ACP agents)
```

- **In-process by default.** `fry` starts the core inside the CLI for fast startup. `fry gateway` runs the same core as a long-lived daemon for chat platforms, cron and the GUI, and the TUI can attach to it. No daemon is required for coding.
- **Monorepo packages:** `core` (runner, context, tools, policy), `providers`, `agents` (external agent backends), `tui`, `gateway`, `extensions` (skills, hooks, plugins, MCP), `cli`.

## 4. Feature design

### 4.1 Agent loop
- Streaming turns; each step reloads projected history from the event log, so crashes and multiple clients are safe.
- Tool calls start as soon as their arguments finish streaming. Read-only tools run in a parallel pool (default 10); writes are admitted by path reservation; shell and other exclusive tools act as barriers. Results commit in model order.
- **Inbox:** typing while the agent works either *steers* (delivered after the current tool batch) or *queues* (next turn). Esc interrupts and keeps work done so far.
- **Loop guard:** a nudge at 3 identical calls, a halt at 6. Per-agent step caps and budget caps.
- Retries with jittered backoff, retry-after support, one overflow-triggered compaction, and output-limit continuation.

### 4.2 Tools
- **Always loaded (≈8):** `read`, `edit` *or* `patch` (chosen per model), `write`, `bash`, `grep`, `glob`, `todo`, `tool_search`.
- **Deferred, loaded through `tool_search`:** `task` (subagents), `ask_user`, `plan`, `skill`, `web_search`, `web_fetch`, `run_code`, `memory`, `session_search`, `cron`, `send_message`, `browser`, `lsp`, all MCP and plugin tools.
- Each tool returns three parts: a machine value, compact model-facing content, and UI metadata. Tools declare `parallel` or `exclusive` and an availability check.
- `edit` requires a prior read, matches exactly, then with quote and whitespace normalisation, and on a miss returns the nearest lines. LSP diagnostics and the formatter run after each edit.
- `bash` keeps a working directory, moves long commands to the background, and spills large output to a file with a head/tail preview and the path.
- `run_code` ("code mode"): the model writes a short script against a generated SDK of tools; only the script's output returns. Droid reports 312 tool calls in 2 model requests this way. Used for MCP and bulk work.

### 4.3 Token and speed engine
- Request order: tools → system → project context → conversation, with cache breakpoints on the last tool, the system parts and the conversation tail.
- Nothing volatile in the system prompt. Date, cwd, mode and sandbox state go in a user-role snapshot that is re-sent only when it changes.
- The tool list is frozen, sorted and append-only. Plan mode and permission modes never alter it.
- AGENTS.md and config changes mid-session are appended as update messages.
- A cheap model handles titles, summaries, the approval guardian and background review by default.
- Subagents isolate noisy work; forks reuse the parent's cached prefix.
- **Visible accounting:** status line shows context %, cache-hit %, tokens and cost; `/usage` explains the last cache miss. Budgets per session, subagent and cron job stop runaway spend.

### 4.4 Context lifecycle: compaction and session switch
Cheapest step first:
1. **Spill** oversized tool results to disk at write time.
2. **Prune** old tool results to placeholders with no model call.
3. **Precompute** a structured summary in the background before the ceiling is reached.
4. **Compact:** send the live conversation plus the summary instruction, so the request hits the cache. Keep recent turns verbatim. Sections: Objective, Requirements, Decisions, Work State, Next Move, Relevant Files, Open Questions.
5. **Restore:** reload AGENTS.md, memory, the todo list, active skills and the five most recent files.
6. **Session switch (handoff):** after repeated compactions, or on `/handoff`, Fry opens a linked child session seeded with a reference brief — the summary, todo list, file list with line pointers, spill-file paths and the parent session ID. A `session_search` tool lets the new session pull exact details from the old one. The switch is shown in the UI and can be undone.

Message roles stay typed through summarisation; research found planted instructions survive compaction in harnesses that flatten roles to text.

### 4.5 Safety
- **Modes:** plan (no edits), ask, auto-edit, auto (a guardian model reviews flagged actions), full access. Shift+Tab cycles.
- **Rules:** allow / ask / deny patterns, deny always wins, layered managed → user → project → session. Hard floors (for example `rm -rf /`, credential files) apply in every mode.
- **Sandbox on by default:** bubblewrap on Linux, Seatbelt on macOS, writes limited to the workspace, network through an allowlist proxy. Fails closed.
- **Workspace trust:** project hooks, MCP servers and plugins do not run until the folder is trusted.
- **Checkpoints:** shadow-git snapshot before and after each step; `/undo`, `/redo`, `/rewind` to any message.

### 4.6 Extensibility
- **Skills:** the open `SKILL.md` standard, read from `.fry/skills`, `.claude/skills` and `.agents/skills`. Only names and one-line descriptions sit in the prompt.
- **AGENTS.md** per directory, with CLAUDE.md as a fallback.
- **Commands:** `.fry/commands/*.md` with `$ARGUMENTS`. **Custom agents:** `.fry/agents/*.md` with tools, model and prompt.
- **Hooks:** shell commands on lifecycle events (session start, prompt submit, pre/post tool, permission request, stop, pre/post compact, subagent stop) using the same JSON-in / exit-code contract as Claude Code, so existing hooks port over.
- **Plugins:** hot-reloadable TypeScript that can register tools, commands, providers, UI components and gateway adapters.
- **MCP:** stdio and HTTP, OAuth, elicitation; tools deferred by default and callable from `run_code`. "Connectors" are curated MCP presets with one-step sign-in.
- **Headless:** `fry run --json`, a TypeScript SDK, and `fry acp` so editors can drive Fry.

### 4.7 Models, API keys and subscriptions
- **API keys** for any provider, using the models.dev catalog (330 providers) plus custom OpenAI-compatible endpoints and local models through Ollama. Switch models mid-session; compaction runs first so the new model starts clean.
- **ChatGPT plan:** OpenAI's official "Sign in with ChatGPT" flow for open-source harnesses. This requires Fry to be open source and accepted on that route.
- **GitHub Copilot:** device-flow login, officially supported for third-party harnesses.
- **Claude plan:** Anthropic does not allow a third-party harness to run its own loop on Claude subscription tokens. The route opencode, Zed and JetBrains use is a "Claude Agent" backend: Fry drives the user's own installed, logged-in `claude` through the Claude Agent SDK or ACP. Fry never reads or stores the credentials. Whether a distributed product may market this is contested in Anthropic's terms, so we ask Anthropic before advertising it.
- **Google:** Gemini models run in Fry's own loop with a Gemini API key. A Google subscription works the same way as Claude's — the unmodified official CLI (now Antigravity CLI; Gemini CLI stopped accepting consumer sign-in in June 2026) driven over ACP.
- **Test setup:** development uses the owner's Claude and Gemini API keys from Phase 0, which exercises two different wire protocols and cache models early. The Claude and Google subscriptions are used to build the agent backends in Phase 4.

### 4.8 Agent backends and manager mode
- **Discovery:** merge the ACP registry (46 agents, including Claude Agent, Codex, Copilot, opencode, goose, Qwen and Cursor) with a PATH probe. This machine already has `claude`, `opencode` and `hermes`.
- **As a model choice:** pick "Claude Agent" or "Codex" in the model picker and the whole turn runs on that backend, with Fry's UI, todos and permissions on top.
- **As a manager:** Fry plans the work, gives each task to an agent in its own git worktree, streams progress into a task board, and answers each agent's permission requests through Fry's own policy engine.
- **Verification is done by Fry, not the worker:** diff review, test and lint runs, and an optional second-model reviewer before anything merges.
- Repeatable multi-agent jobs are saved as workflows (4.12).

### 4.9 Personal assistant
- **Gateway:** one adapter interface (connect, send, edit, typing, approval card, media). Telegram first, then Slack, WhatsApp Cloud API and Discord, then email, Matrix, Signal and webhooks. New platforms are plugins, so the list can keep growing. Unofficial WhatsApp Web (Baileys) is opt-in because of ban risk.
- **Access:** default deny; unknown senders get a pairing code the owner approves in the CLI.
- **In chat:** edit-in-place progress, tool-activity bubbles, approve/deny buttons with a timeout that fails closed, and the same slash commands as the CLI.
- **Cron:** natural language becomes a schedule; each run is a fresh session with its own budget and delivers to a chosen chat. `[SILENT]` suppresses empty results. No heartbeat polling.
- **Memory:** `MEMORY.md` and `USER.md` injected as a frozen snapshot at session start, per-fact files behind them, and full-text search over past sessions.
- **Self-improvement:** after a task, a background fork on the cached prefix decides whether to save or patch a skill or memory, using a restricted tool set. Agent-written skills are marked and reviewable.
- **Browser:** accessibility-tree snapshots with element refs through a CLI plus a skill, the cheapest approach in published comparisons. WebMCP page tools are used when present, behind an experimental flag — it is still a Chrome origin trial and its API changes every release.
- Voice input and replies come after text works.

### 4.10 Terminal experience
- Animated banner, themes and skins, and a flicker-free renderer.
- **Live work view:** a card per tool call (running, done, failed, duration), inline diffs, a subagent tree, and collapsible thinking.
- **Pinned todo panel** created right after the prompt for any multi-step task and ticked off live.
- **Status line:** model, mode, context %, cache-hit %, cost, background jobs.
- **Chat features:** `@` file mentions, `!` shell mode, image paste, message queue, history search, command palette, model and session pickers, transcript view, vim mode, branch and fork.

### 4.11 More features

Everything in 4.1–4.10 is in scope. These are the further features worth having, each tagged with the roadmap phase that delivers it.

**Coding**
- **Repo map** — a tree-sitter symbol map ranked by relevance, built on demand to orient the agent in large repos. Plain search stays the default. [3]
- **Architect / editor split** — a strong model plans, a fast model applies the edits. [4]
- **Oracle and Librarian** — a stronger reasoning model callable as a tool for a second opinion, and a subagent that searches docs and other repos. [4]
- **Review agents** — `/review` and `/security-review`; the reviewer also runs before manager mode merges anything. [3]
- **Goal mode** — `/goal` keeps working until a judge model confirms the goal is met, with round and budget caps. [4]
- **Git workflow** — optional commit per change, branch and pull-request creation, worktree sessions, and a CI / GitHub Action mode built on headless. [3]
- **Background jobs and monitors** — long commands and watchers run in the background; completion starts a new turn. [2]
- **Execution backends** — local, Docker and SSH. [6]
- **File types** — notebooks, PDFs, images and pasted screenshots. [3]
- **Model arena** — run one prompt on two models side by side and compare. [4]

**Assistant**
- **Connectors** — mail, calendar, drive, notes, GitHub and Linear as MCP presets. [5]
- **Proactive briefs** — a scheduled daily summary, built on cron. [5]
- **Webhook triggers** — a GitHub, Linear or any HTTP event starts a session. [5]
- **Voice** — transcribed voice notes in, spoken replies out. [5]
- **Live computer control** — Fry operates the desktop while you talk or type to it; see 4.13. [8]
- **Image generation** tool. [5]
- **Personality** — a `SOUL.md` identity file, output styles, and per-platform tone. [5]
- **Taste learning** — preferences learned from accepted and rejected edits, kept in a file you can read and edit. [5]
- **Profiles** — separate work and personal setups with their own memory, keys and channels. [5]
- **Notifications** — desktop alerts when a task finishes or needs approval [2]; push to the phone through the gateway [5].

**Multi-agent**
- **Agent teams** — a shared task board with ownership, and mailboxes between agents. [4]
- **Kanban view** of tasks across agents, in the TUI and later the GUI. [4, 7]
- **Council** — ask several models the same question and synthesise the answers. [4]
- **Recipes** — a workflow (4.12) packaged with its skills and schedule for sharing. [3]
- **Fry as a worker** — Fry exposes itself over ACP and MCP so editors and other agents can delegate to it. A2A is added if local agents adopt it. [4]

**Reliability and cost**
- **Fallback chains and key pools** — switch provider on an outage or rate limit, always visibly. [4]
- **Stats dashboard** — tokens, cache hits, cost and tool timings per step. [2]
- **Trajectory export and eval runner** — replayable sessions as regression tests. [6]

**Trust**
- **Untrusted-data wrapping** for web, MCP and file content, and an injection scan of context files. [2]
- **Secrets** — credentials in the OS keychain where the agent's own tools cannot read them; redaction in logs and tool output. [1]
- **Skills hub** — install from GitHub or a URL, with trust tiers and scanning. [3]
- **No telemetry by default** — session logs stay on the machine. [0]

**Product**
- **Onboarding wizard, `fry doctor`, self-update.** [6]
- **Remote control** — attach to a running session from a phone or browser. [5, 7]
- **Session export and share** as a file or HTML page. [3]
- **API server mode** — an OpenAI-compatible endpoint so other apps can use Fry as a model. [5]
- **VS Code extension** through ACP. [7]
- **Custom keybindings and a scriptable status line.** [6]

### 4.12 Workflows: multi-agent, multi-model, multi-tool

A workflow is a saved, repeatable job made of steps, where every step chooses its own **agent**, **model** and **tools**. It is the one place where the multi-agent features (4.8), model routing (4.3, 4.7) and the tool system (4.2) meet, and it runs on the same engine whether started by hand, on a schedule or from chat.

```yaml
# .fry/workflows/ship-feature.yaml
name: ship-feature
inputs: { task: string }
budget: { usd: 5, minutes: 60 }
steps:
  - id: plan
    agent: fry                 # a Fry subagent, or an external agent
    model: opus                # strong model for planning
    tools: [read, grep, glob, web_search]
    prompt: "Write an implementation plan for: {{task}}"
    output: { plan: string, files: string[] }

  - id: implement
    needs: [plan]
    agent: fry
    model: sonnet              # faster model for the edits
    tools: [read, edit, bash]
    worktree: true

  - id: review
    needs: [implement]
    parallel:                  # two reviewers, two vendors, at once
      - { agent: fry, model: gemini, role: reviewer }
      - { agent: claude-agent, role: security-reviewer }

  - id: test
    run: pnpm test             # a plain tool step: no model, no tokens
    on_fail: { retry_from: implement, max: 3 }

  - id: approve
    gate: human                # waits for approval in the TUI or in chat
```

**Multi-agent**
- A step runs as a Fry subagent (built-in or a custom agent from `.fry/agents/`) or as any external agent backend — Claude Agent, Codex, opencode, Gemini, or anything in the ACP registry.
- Steps run in sequence, in parallel, as a fan-out over a list, in a loop until a condition holds, or behind a condition.
- Agents share a task board and can message each other; a manager step can hand out and re-assign work.
- Each writing step can get its own git worktree, so parallel agents never touch the same files.

**Multi-model**
- Every step or role names its model. A routing file maps roles to models once (`planner`, `editor`, `reviewer`, `summariser`, `guardian`), so workflows stay portable across setups.
- Built-in step types for common multi-model patterns: **council** (several models answer, one synthesises), **arena** (compare outputs side by side), **architect/editor** (one plans, one edits) and **second opinion** (a stronger model reviews).
- Fallback chains apply per step: if a provider is down or rate-limited, the step moves to the next model and says so.

**Multi-tool**
- Every step has its own tool allowlist, including MCP servers, skills and connectors. A reviewer can be read-only while the implementer can edit and run commands.
- Deterministic steps call a tool directly with no model at all: run a command, call an MCP tool, make an HTTP request, send a chat message.
- `run_code` steps script many tool calls in one go; model steps still call tools in parallel as usual.

**Engine**
- **Typed hand-offs.** A step declares its output shape; only that output flows to later steps, so each step starts with a small, clean context.
- **Durable.** Every step is recorded in the session event log. A crashed or stopped run resumes where it left off, and finished steps are not re-run.
- **Gates.** Human approval, test and lint checks, and reviewer verdicts can each block the next step.
- **Budgets.** Money, time and step limits per run and per step; the run halts when one is hit.
- **Visible.** The TUI shows the run as a live step list: who is working, on which model, with which tools, tokens and cost per step.
- **Triggers.** A slash command, `fry workflow run`, a cron schedule, a webhook, or a chat message through the gateway.
- **Two ways to write one.** YAML for most jobs; a script (`agent()`, `parallel()`, `pipeline()`) when the logic needs real code. Fry can also draft a workflow from a description and save it.
- **Shareable.** A recipe (4.11) is a workflow packaged with its skills and schedule.
- **Built in:** plan → implement → review → test; research fan-out with synthesis; council; bug-fix loop that runs until tests pass.

Lands in stages: the engine with Fry subagents, per-step models and tools in Phase 3; external agents as step runners and the multi-model step types in Phase 4; cron, webhook and chat triggers in Phase 5; a visual editor in Phase 7.

### 4.13 Live computer control

Fry's answer to ChatGPT's Skydive, which launched on 14 December 2026: you speak or type while the agent operates your whole desktop in front of you, and you can interrupt or take over at any moment.

- **What is copied:** the experience — live voice, barge-in, an on-screen overlay showing each action before it happens, instant takeover on mouse or keyboard input, and review gates before anything irreversible.
- **What cannot be copied:** the engine. Skydive streams live video into one proprietary model through a serving mode with no API. Fry's speed comes from the loop instead: reading the accessibility tree before pixels, sending only what changed, several actions per model call, local verification, and a fast "driver" model with a stronger "navigator" on call.
- **What is better:** any model instead of one; Linux and Windows as well as macOS; chosen apps instead of the whole desktop; blackout rules that hide sensitive windows before anything leaves the machine; and Fry's shell, file tools and workflows for when a command beats the mouse.
- Live mode is an ordinary Fry session: observations are tool results, actions are tool calls, and both pass through the permission engine and the event log.

The full design, stages and targets are in [docs/phases/phase-8-live-control.md](docs/phases/phase-8-live-control.md).

## 5. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript, pnpm monorepo | The three reference harnesses with reusable code are TypeScript, as are the MCP, ACP, Claude Agent and Codex SDKs |
| Runtime | Node 24.11+ | Built-in SQLite; runs on the current machine. Node 26 only becomes necessary if we move to OpenTUI |
| TUI | `pi-tui` (chosen in Phase 0) | Differential rendering with synchronized output, coalesced frames, Markdown, editor and overlays; runs on Node 24. The UI only draws session events, so OpenTUI can still replace it later |
| Model layer | Our own narrow provider interface, implemented first with `pi-ai` | Explicit cache control and unified thinking across providers; replaceable with native adapters |
| Storage | SQLite event log, files for spill and memory, shadow git for snapshots | |
| Sandbox | `sandbox-runtime` (bubblewrap and socat are already installed here) | |
| Gateway | grammY, discord.js, Slack Bolt | |

## 6. Code reuse and licensing

Reuse is practical for self-contained modules, not wholesale. opencode v2 is written in Effect throughout, Hermes is Python, and the DeepSeek Harness is built on a plugin framework, so most of their logic is ported by design rather than copied.

- **Lift or adapt (MIT / Apache-2.0):** opencode's shell command scanner, edit matching, patch grammar and cache policy; the DeepSeek Harness's batch scheduler and spill policy; pi's model and TUI libraries; Codex's patch format; Anthropic's sandbox runtime.
- **Port the design:** everything from Hermes.
- **Design only, original code:** Claude Code (proprietary).
- **Do not copy:** Crush (source-available licence that forbids competing use); any project's OAuth client IDs.
- Keep a `THIRD_PARTY_NOTICES` file from the first borrowed line.
- **Fry's own licence:** open source, MIT proposed. It matches opencode, Hermes, pi and the DeepSeek Harness, and Apache-2.0 code can be included with its notices.

## 7. Roadmap

| Phase | Delivers | Done when |
|---|---|---|
| **0. Foundations** ✅ | Repo, event log, provider interface, one-day TUI spike | A streamed reply renders flicker-free and is replayable from the log |
| **1. Coding agent** | Loop, eight core tools, permission modes, tool cards, todo panel, AGENTS.md, resume, cost display | Fry can fix a real bug in a repo end to end |
| **2. Context engine** | Cache discipline, spill, prune, compaction, session handoff, checkpoints, sandbox, subagents | A multi-hour session keeps ≥90% cache hits and survives handoff with the task intact |
| **3. Extensibility** | Skills, commands, hooks, custom agents, MCP with deferred tools and code mode, plugins, LSP, workflow engine | An existing Claude Code skill and hook run unchanged; a three-step workflow with different models and tools per step runs and resumes |
| **4. Models and agents** | models.dev catalog, ChatGPT and Copilot sign-in, Claude Agent and Codex backends, ACP client and server, manager mode, external agents and multi-model steps in workflows | Fry delegates two tasks to two different agents and verifies both |
| **5. Assistant** | Gateway daemon, Telegram then others, pairing, cron, memory, self-improving skills, browser, workflow triggers | A scheduled job delivers to Telegram and an approval works from the phone |
| **6. Hardening** | Guardian auto mode, benchmark runs, themes, packaging, docs | Published Terminal-Bench result; one-line install |
| **7. GUI** | Desktop and web client on the same protocol | Feature parity with the TUI |
| **8. Live computer control** | Screen and UI-tree perception, input control, live loop, overlay, voice with barge-in, safety gates | A task is completed by voice alone, including one spoken correction, with takeover in under 100 ms |

The features in §4.11 land in the phase shown in brackets beside each one. Each phase has its own checklist in [docs/phases](docs/phases/).

**Phase 0 result (15 Dec 2026).** Four packages (`core`, `providers`, `tui`, `cli`), a SQLite event log, a provider interface implemented with `pi-ai`, and an interactive TUI with banner, streaming Markdown, thinking display, working indicator, status line, model and session pickers, message queueing and interrupt. `fry -p`, `-c`, `-r`, `sessions`, `replay` and `models` work. 27 tests pass, including terminal tests on a headless xterm. Verified only with the offline demo model: no API key was available, so Claude and Gemini replies are untested.

## 8. Targets

- System prompt plus always-loaded tools under about 3,000 tokens.
- Cache-read share of input tokens at or above 90% in sessions longer than 20 turns.
- First paint under 300 ms; no full-screen redraws.
- Fewer tokens per solved task than Claude Code and opencode on the same model, measured on a fixed task set from Phase 2 onward.

## 9. Risks and open decisions

- **Claude subscription support** rests on a contested reading of Anthropic's terms. It ships as an agent backend only, and is not advertised without Anthropic's answer.
- **ChatGPT sign-in** depends on Fry staying open source and being accepted by OpenAI. It cannot be tested until someone with a ChatGPT plan tries it.
- **TUI choice (settled in Phase 0):** `pi-tui` met the targets — about 140 ms to first paint and no screen clears while streaming, measured in a pseudo-terminal. OpenTUI was not tried because it needs Node 26 or Bun, which this machine does not have.
- **Scope.** Hermes shows where "everything" leads. Each phase ships something usable, and the plugin API carries the long tail.
- **Decided (15 Dec 2026):** Fry is open source for now; Telegram is the first chat platform, with Slack, WhatsApp, Discord and others after; testing uses Claude and Gemini API keys and subscriptions.
- **Live control speed** depends on the model. Without a realtime model API that accepts screen frames, Fry Live will be slower than Skydive.
- **Still open:** the final product name, and confirming MIT as the licence.

## 10. Research caveats

Nothing from the reference harnesses was run; findings come from reading source and docs. Claude Code details are from public documentation only. Benchmark and token-cost comparisons are mostly vendor-reported. WebMCP status, provider policies and library versions were checked on 15 Dec 2026 and change often.
