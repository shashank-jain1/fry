# Phase 4 — Models and agents

**Status:** built on the `phase-4` branch, 15 Dec 2026; see section 14 for what was checked and what differs from this design. Fry's own loop has not yet run against a real Claude or Gemini model; the agent backends have run against a real agent (opencode).

**Goal:** Fry works with any model or subscription the user has, can hand work to other coding agents on the machine, and checks their work before keeping it.

**Depends on:** Phase 3 (workflow engine, custom agents, MCP).

---

## 1. What this phase adds

| Area | What the user gets | Built on |
|---|---|---|
| **Model catalog** | Every provider pi-ai knows (about 50), custom OpenAI-compatible endpoints, local models through Ollama, and an optional models.dev refresh | pi-ai's catalog |
| **Switching** | `/model` mid-session compacts first, so the new model starts from a summary rather than a cold copy of the old cache | Phase 2 compaction |
| **Resilience** | Fallback chains and key pools; every switch is shown and logged | A provider wrapper |
| **Roles** | A routing table maps `planner`, `editor`, `reviewer`, `summariser`, `guardian`, `oracle` to models | Config, workflows, compaction |
| **Agent backends** | Any ACP agent (Claude Agent, Codex, Gemini CLI, Copilot, opencode, Hermes, goose, …) as a model choice, under Fry's UI and permission rules | The ACP SDK |
| **Fry as a worker** | `fry acp` (Fry inside Zed, JetBrains or another manager) and `fry mcp` (Fry as a tool for other agents) | The same SDKs, server side |
| **Manager mode** | Fry splits a goal into tasks, gives each to an agent in its own git worktree, verifies the result itself, and merges only what passes | Workflows plus worktrees |
| **Workflows, continued** | External agents as step runners; council, arena, architect/editor and second-opinion steps; per-step fallback | Phase 3 engine |
| **Built-in agents** | `oracle` (a stronger model for hard questions) and `librarian` (documentation research with a new `web_fetch` tool); `/goal` mode | Custom agents |

Three rules shape the design:

1. **Fry never handles another product's credentials.** It drives the user's own installed, logged-in agent CLIs over ACP and never reads their auth files. It does not reuse another product's OAuth client ID.
2. **Every switch is visible.** A fallback, a key rotation or a model change is logged as an event and shown as a notice. Nothing changes models silently.
3. **Workers are checked by Fry, not by themselves.** An agent's claim that it finished counts for nothing. Fry looks at the diff, runs the checks and, if asked, has a second model review the change before anything is merged.

## 2. Model catalog

### 2.1 Built-in providers

`PiProvider` registers every chat provider pi-ai ships (Anthropic, Google, OpenAI, OpenRouter, Groq, Mistral, xAI, DeepSeek, Cerebras, Fireworks, Together, Hugging Face, Vercel AI Gateway, Bedrock, Vertex, Azure, Moonshot, Z.ai, MiniMax, Qwen and others), not just the first four. Provider and model ids are pi-ai's.

- `fry models` groups models by provider, marks which providers have credentials, and with `--all` lists providers that have none. A provider with no credentials stays listed but cannot be picked without a key.
- Aliases (`sonnet`, `opus`, `gemini`, …) stay. Users add their own in config: `"aliases": { "fast": "groq/llama-4-scout" }`.
- Keys come from the environment variable pi-ai expects for that provider, or from `fry auth set <provider>`.

### 2.2 Custom endpoints and Ollama

```jsonc
// ~/.config/fry/config.json
"providers": {
  "work-proxy": {
    "api": "openai-completions",          // or "openai-responses", "anthropic-messages"
    "baseUrl": "https://llm.example.com/v1",
    "apiKeyEnv": "WORK_PROXY_KEY",         // or a key saved with `fry auth set work-proxy`
    "models": [{ "id": "qwen3-coder", "contextWindow": 128000, "maxOutput": 16000, "reasoning": false }]
  }
}
```

- A custom provider becomes `work-proxy/<model-id>` and works everywhere a built-in one does.
- **Ollama** is detected automatically: on `fry models` and at start-up (with a 300 ms limit), Fry asks `http://127.0.0.1:11434/api/tags` (or `OLLAMA_HOST`) for local models and adds them as `ollama/<name>` through Ollama's OpenAI-compatible endpoint. If Ollama is not running, nothing is added and nothing is printed. `"ollama": false` in config turns detection off.
- Custom and Ollama models have no price, so cost shows as `$0` with a note "no price known" in `/usage`.

### 2.3 models.dev refresh

pi-ai's catalog is fixed at its release. `fry models --refresh` downloads `https://models.dev/api.json`, keeps only providers whose API is OpenAI-compatible and that pi-ai does not already ship, and stores them in the data folder (`catalog.json`). They appear as extra providers that need a key, like custom ones. The refresh is only ever run by the user; Fry never downloads it on its own.

### 2.4 Switching models mid-session

`/model <ref>` (and the model picker) on a session that already has a conversation:

1. If the conversation is under 8,000 tokens, switch at once. Re-reading that much is cheaper than a summary.
2. Otherwise compact first with the current model (the normal Phase 2 compaction, trigger `"model-switch"`), then switch. The notice says "Compacted before switching to X (saved N tokens)".
3. If compaction fails, still switch and say that the new model reads the full history.
4. Switching to or from an agent backend (section 5) always starts the backend from a summary. An agent backend cannot be given Fry's history as messages.

`model.changed` gains an optional `compacted: boolean`.

## 3. Resilience: fallback chains and key pools

### 3.1 Fallback chains

```jsonc
"fallback": {
  "anthropic/claude-sonnet-5-5": ["google/gemini-3.8-flash", "openrouter/anthropic/claude-sonnet-5.5"],
  "*": ["google/gemini-3.8-flash"]          // applies to any model without its own chain
}
```

- A `FallbackProvider` wraps the real provider. When a request fails **before any text, thinking or tool call has streamed**, with a reason that another provider could fix (network error, timeout, HTTP 5xx, overloaded, rate limit after pi-ai's own retries, or no credentials), it retries the same request on the next model in the chain.
- A failure after output has started is not retried. The partial reply is kept and the error shown, as today, because a second model cannot continue the first one's half-written reply.
- Context errors (`prompt too long`) and refusals are never retried on another model.
- The session records `model.fallback {from, to, reason}`. The TUI shows a warning notice: "Claude Sonnet 5.5 failed (overloaded); using Gemini 3.8 Flash for this turn". `fry -p --json` prints the event.
- The fallback lasts for the rest of the turn. The next turn tries the primary model again, unless it failed in the last 5 minutes, in which case the chain starts from the fallback and says so once.
- The prompt cache is per model, so a fallback costs one uncached request. This is the price of staying up.
- In workflows, a step's `model` may be a list: `model: [opus, gemini]` is a chain for that step only.

### 3.2 Key pools

`fry auth add <provider> [--label name]` adds a second (third, …) key for the same provider. `fry auth list` shows labels and the last four characters, never whole keys.

- On HTTP 401, 403 or 429 from a key, the provider marks that key as resting (60 s for 429, until restart for 401/403) and retries the request with the next key, before falling back to another model.
- The session records `auth.rotated {provider, from, to, reason}` with labels only. The TUI shows "Rate-limited on key `work`; switched to key `personal`".
- Environment keys are always first in the pool, followed by stored keys in the order they were added.

## 4. Roles and routing

```jsonc
"roles": {
  "planner": "opus", "editor": "sonnet", "reviewer": "gemini",
  "summariser": "haiku", "guardian": "haiku", "oracle": "opus"
}
```

A project may set its own roles in `.fry/settings.json`. Roles name models only, so trust is not needed.

- Anywhere a model reference is accepted, `role:<name>` resolves through this table: workflow steps, custom agents' `model:` field, `--model`, `/model`.
- An unset role falls back to the session's model, with no warning. Workflows written with roles therefore run on any setup.
- **Used by Fry itself:** compaction summaries use `summariser` when set (otherwise the session model, as before). The built-in `oracle` agent uses `oracle`, then `planner`. `guardian` is reserved for Phase 6's auto mode.
- **A command's `model:` field** (read but unused in Phase 3) now runs that command as a one-turn subagent on the named model, and its result returns to the main conversation. The main model's cache is untouched.

## 5. Agent backends (ACP)

### 5.1 What ACP gives us

The Agent Client Protocol (Apache-2.0, JSON-RPC over stdio) is how editors drive coding agents. Fry is the **client**: it starts the agent process, opens a session for a folder, sends prompts and receives a stream of updates (message chunks, thoughts, tool calls with status and diffs, plans). The agent asks the client for permission before risky actions and may ask it to read and write files. Fry uses `@agentclientprotocol/sdk` 2.x (stable v1 protocol).

### 5.2 Discovery

`fry agents` lists the agents Fry can use, from three sources merged by id:

1. **Known agents**, built into Fry with the command that starts each one in ACP mode:

   | Id | Name | Command | Notes |
   |---|---|---|---|
   | `claude` | Claude Agent | `claude-agent-acp` | Uses your logged-in `claude`. Install: `npm i -g @agentclientprotocol/claude-agent-acp` |
   | `codex` | Codex | `codex-acp` | Install: `npm i -g @agentclientprotocol/codex-acp` |
   | `gemini` | Gemini CLI | `gemini --acp` | |
   | `copilot` | GitHub Copilot | `copilot --acp` | |
   | `opencode` | opencode | `opencode acp` | |
   | `hermes` | Hermes | `hermes acp` | |
   | `goose` | goose | `goose acp` | |
   | `qwen` | Qwen Code | `qwen --acp` | |

2. **The ACP registry** (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`, 46 agents). `fry agents --refresh` downloads it to the data folder; it is never fetched automatically. Registry entries add names, descriptions, licences and install hints.
3. **Config**, which can add an agent or override a command: `"agents": { "mine": { "command": "my-agent", "args": ["--acp"], "env": {} } }`.

Each agent is shown as **ready** (its command is on `PATH`), **installable** (with the install command to run yourself) or **not available on this platform**. Fry never downloads or installs an agent itself. A registry entry that offers `npx` is shown as an install hint, not run with `npx -y`, because that would download and run code the user never chose.

### 5.3 Running a turn on an agent backend

An agent backend is a model choice: `--model agent/claude`, `/model agent/opencode`, or the "Agents" section of the model picker. The session's model becomes `{provider: "agent", id: "claude"}`.

Turn flow:

1. On the first turn Fry starts the agent process in the session's folder, calls `initialize` (client capabilities: `fs.readTextFile` and `fs.writeTextFile`; no terminal) and `session/new` with the folder and Fry's MCP servers. If the agent says authentication is needed, the turn ends with "Log in to Claude Agent with its own CLI first (`claude`), then try again". Fry never runs an agent's login.
2. The user's message (with `@file` attachments as resource blocks) goes to `session/prompt`.
3. Updates are mapped to Fry events, so the existing transcript, tool cards and todo panel work unchanged:

   | ACP update | Fry |
   |---|---|
   | `agent_message_chunk` | assistant text delta |
   | `agent_thought_chunk` | thinking delta |
   | `tool_call` / `tool_call_update` | an **agent tool card**: title, kind, status, locations and diff content. Logged as `agent.tool` events |
   | `plan` | `todo.updated` (the todo panel) |
   | usage, if the agent reports it | turn usage; otherwise usage is shown as "via agent" with no cost |

4. When the prompt resolves, the turn ends with its stop reason (`end_turn`, `cancelled`, `max_tokens`, `refusal`). Esc sends `session/cancel`.
5. The agent process stays alive for the session and is stopped when the session closes. The agent's session id is logged (`agent.session`) so that `fry -c` can call `session/load` when the agent supports it, or start a new agent session from a summary when it does not.

**Permissions.** An agent's `session/request_permission` goes through Fry's policy engine:

- The tool call's ACP kind maps to a Fry kind: `read`, `search`, `think` and `fetch` → read; `edit`, `delete`, `move` → edit; `execute` → exec; `other` → exec.
- Plan mode rejects edits and execution. Full mode allows everything except the hard floors (Phase 1). Ask and auto-edit modes behave as for Fry's own tools: allow rules apply (`agent(claude:execute)` style rules match `agent(<id>:<kind>)`), otherwise the approval panel shows the agent's title, the command or the diff, and the options the agent offered.
- The answer is one of the agent's own option ids (`allow_once`, `allow_always`, `reject_once`, `reject_always`). "Allow always" also adds a session rule in Fry.

**File access.** When the agent reads or writes through the client, Fry checks the path the same way as its own `read` and `write` tools: deny rules, the protected-path floor and the trusted-folder boundary. Writes go through Fry's checkpoint, so `/rewind` undoes them. Agents that write files directly (without the client) are outside Fry's control except for their permission requests. This is stated in `/agents` and in the doc.

**What Fry adds on top:** the UI, the log (replay and export work), todos, permissions, checkpoints, budgets and verification. **What it cannot add:** Fry's token engine. The agent runs its own loop on its own context.

### 5.4 Subscriptions

- **Claude plan:** through the Claude Agent backend, which drives the user's own `claude`. Anthropic's terms on whether a distributed product may advertise this are contested, so the README describes the backend without promising "use your Claude subscription". Not to be advertised before Anthropic answers.
- **Google plan:** through the Gemini CLI backend.
- **ChatGPT plan:** through the Codex backend now. Fry's own "Sign in with ChatGPT" needs acceptance on OpenAI's open-source route; moved to 4b.
- **GitHub Copilot:** through the Copilot CLI backend now. GitHub's documented route for a third-party harness is its own registered OAuth or GitHub App; reusing VS Code's client ID is not sanctioned. Fry's own Copilot login needs Fry to have its own OAuth app; moved to 4b.

## 6. Fry as a worker

### 6.1 `fry acp`

Fry speaks ACP as an **agent**, so Zed, JetBrains, another Fry or any ACP client can drive it.

- `initialize` reports `loadSession: true`, prompt capabilities `image: false`, `embeddedContext: true`.
- `session/new {cwd, mcpServers}` creates a Fry session in that folder (with the folder's extensions, trust and config as if `fry` were started there; MCP servers from the client are added to Fry's own).
- `session/prompt` runs a turn. Fry's events stream back as `session/update`: text and thinking chunks, tool calls with kind, status, locations and diffs (`edit`/`write` results as diff content), and the todo list as a `plan`.
- Fry's permission requests become `session/request_permission` to the client, with options allow once, allow always and reject. The client's answer is the user's answer.
- If the client offers `fs` capabilities, Fry still reads and writes files itself (it needs checkpoints); the client sees the changes through tool-call diffs.
- `session/cancel` interrupts the turn, like Esc. `session/load` resumes a Fry session id from the log and replays it as updates.
- `session/set_mode` maps to Fry's permission modes (`ask`, `auto-edit`, `full`, `plan`), offered as the session's modes.
- Logging goes to stderr. stdout carries protocol messages only.

### 6.2 `fry mcp`

An MCP server over stdio, for agents that speak MCP but not ACP (Claude Code, Cursor, opencode's MCP config, another Fry).

| Tool | What it does |
|---|---|
| `fry_run {prompt, cwd?, model?, mode?}` | Runs a headless Fry session to completion and returns its final reply, files changed and cost. `mode` defaults to `plan` (read-only) and may not be wider than the server's `--mode` |
| `fry_sessions {cwd?}` | Lists recent Fry sessions |
| `fry_workflow {name, inputs}` | Runs a workflow headlessly; approval gates are refused unless the server runs in `full` mode |

Permission prompts cannot reach a user through MCP, so `fry mcp` never asks. Anything not allowed by the mode and rules is denied, and the result says so.

## 7. Manager mode

### 7.1 What the user does

```
fry delegate "add retry to the HTTP client; add a --verbose flag" --agents claude,opencode --check "pnpm test"
```

or, inside the TUI, `/delegate <goal>`. Both run the built-in `manager` workflow:

1. **Plan.** The `planner` role (or the session model) splits the goal into independent tasks, each with a title, instructions and the files it expects to touch. Typed output; one retry on a bad shape. With a single task, this step is skipped.
2. **Delegate.** Each task gets a git worktree (7.2) and an agent: the next in `--agents`, round-robin, or Fry's own `general` agent when none is given. Tasks run in parallel (up to 4). Each worker's progress streams into the task board.
3. **Verify** (7.3), outside the worker, in the task's worktree.
4. **Merge** what passed into the current branch, one task at a time, re-running checks after each merge. Tasks that failed are kept on their branches and reported.

In `ask` mode the merge is a gate: the user sees each task's diff summary and verdict and approves the merge. In `full` mode passing tasks merge without asking.

### 7.2 Worktrees

- `git worktree add -b fry/<run>/<task> <data>/worktrees/<repo>/<run>-<task> HEAD`. The worktree lives under Fry's data folder, not inside the repository, so it never shows up in `git status`.
- The task's agent session runs with that folder as its working directory. Fry's sandbox (when on) allows writes to the worktree only.
- Uncommitted changes in the main checkout are not copied. The manager warns before starting if the main checkout is dirty, because merges will need a clean tree. It does not stash on the user's behalf.
- After a merge or a discard the worktree is removed. The branch is deleted after a merge and kept after a failure (`fry delegate --clean` removes kept ones).

### 7.3 Verification

A task passes only if every check passes:

1. **Diff:** the worker made changes (`git diff HEAD` in the worktree is non-empty), the changes stay inside the files it was given or the repository, and no protected path was touched. Fry commits the worker's changes on the task branch itself (author: the user's git identity, message "fry: <task title>").
2. **Checks:** each `--check` command (or the workflow's `check:` list, or the project's `.fry/settings.json` `"checks"`) is run in the worktree with Fry's exec permission rules. A non-zero exit fails the task. The output tail is kept for the report.
3. **Review (optional):** with `--review` or `review: true`, the `reviewer` role reads the diff and the task and returns `{verdict: "pass" | "fail", reasons: string[]}`. A reviewer that is the same model as the worker is allowed but flagged in the report.

On failure, a task may be retried once on the same agent with the failure output appended (`--retries`, default 1), then is reported as failed.

### 7.4 Task board

The TUI shows the run in the workflow panel, extended into a task board: one row per task with agent, status (planning, working, verifying, passed, failed, merged), the worker's current tool, elapsed time and cost. `/delegate` with no arguments shows the last run's board. Agent teams with shared mailboxes and a kanban view are moved to 4b.

## 8. Workflows, continued

### 8.1 External agents as step runners

In any agent step, `agent:` may name an ACP agent with an `acp:` prefix or a known id that is not a Fry agent (`agent: acp:claude`, `agent: opencode`). The step runs as an agent-backend child session (section 5.3) and its final reply is the step's output. Typed outputs work the same way (the schema is appended to the prompt and the reply is parsed). `tools:` does not apply to external agents and is a load error for them. `mode:` does: it governs their permission requests.

`worktree: true` on an agent step runs it in a fresh worktree; the step's output gains `branch` and `diff` (stat) fields.

### 8.2 Multi-model step types

Each is shorthand that the loader expands into existing step kinds, so resume, budgets and logging need nothing new.

| Step | YAML | Expands to |
|---|---|---|
| **council** | `council: {models: [opus, gemini, gpt], prompt, synthesise: role:planner}` | parallel prompt steps, one per model, then a synthesis step that sees all answers |
| **arena** | `arena: {models: [...], prompt, judge?: model}` | parallel steps; output is all answers side by side, plus the judge's ranking when a judge is given |
| **architect** | `architect: {planner: opus, editor: sonnet, prompt}` | a read-only planning step, then an editing step that gets the plan |
| **second opinion** | `second_opinion: {model: opus}` on any agent step | the step, then a review step on the stronger model whose verdict can fail the step |

Built-in workflows added: `council` (ask several models one question) and `manager` (section 7).

### 8.3 Fallback per step

`model: [opus, gemini]` on a step is a fallback chain for that step (section 3.1).

## 9. Built-in agents and goal mode

- **oracle:** a read-only agent on the `oracle` role (then `planner`, then the session model) for hard design and debugging questions. Its prompt asks for a direct recommendation with reasons, not a survey.
- **librarian:** a read-only agent for documentation and library research. Tools: `read`, `grep`, `glob`, `web_fetch`.
- **`web_fetch {url, prompt?}`**, a new tool: fetches an `http(s)` URL (no private or link-local addresses; 10 s limit; 2 MB cap), converts HTML to Markdown-like text, and returns it fitted with the spill rule. Permission kind `fetch`: asked in `ask`, `auto-edit` and `plan` modes unless a rule allows the domain (`web_fetch(domain:docs.python.org)`); allowed in `full`. Fetched text is wrapped as untrusted content, as MCP results are.
- **`/goal <condition>`** keeps working until a goal is met: each round is a normal turn with the goal restated, followed by a check, either `--check "<command>"` (the goal is met when it exits 0) or the `reviewer` role judging the condition against the latest diff and reply. Stops after `--max 5` rounds, on Esc, or when the budget runs out. Built on the workflow engine as the built-in `goal` workflow, so it shows on the panel and can be resumed.

## 10. Events

New logged events:

- `model.fallback {from, to, reason}`
- `auth.rotated {provider, from, to, reason}` (labels, never keys)
- `agent.session {agent, agentSessionId}` — the ACP session behind a Fry session
- `agent.tool {callId, title, kind, status, locations?, content?}` — an agent's tool call, as last updated
- `worktree.created {path, branch, task}`, `worktree.removed {path, merged}`
- `task.verified {task, passed, checks: [{name, ok, tail}], review?}`
- `task.merged {task, branch, commit}`

`model.changed` gains `compacted?`. `CompactionTrigger` gains `"model-switch"`. `permission.requested` gains an `agent?` field for requests from agent backends.

## 11. Commands

| Command | Does |
|---|---|
| `fry models [--all] [--refresh]` | Grouped catalog; `--refresh` pulls models.dev |
| `fry auth add <provider> [--label]` | Adds a key to a provider's pool |
| `fry agents [--refresh]` | Known, registry and configured agents with status and install hints |
| `fry acp` | Runs Fry as an ACP agent on stdio |
| `fry mcp [--mode plan]` | Runs Fry as an MCP server on stdio |
| `fry delegate <goal> [--agents a,b] [--check cmd]… [--review] [--clean]` | Manager mode |
| `/agents`, `/delegate`, `/goal` | The same, in the TUI |

## 12. Safety

- Agent processes run with the user's rights, outside Fry's sandbox. Fry controls only what the agent asks it: permission requests and client file access. `/agents` and the model picker say this.
- Fry never reads an agent's credential files and never runs an agent's login. It never downloads an agent.
- Merges happen only after verification, and in `ask` mode only after the user approves.
- `fry mcp` never prompts and defaults to `plan` mode; `fry acp` asks its client.
- `web_fetch` refuses private addresses and asks before contacting a new domain.
- Fallback never crosses a data boundary silently: the notice names the provider the request went to.

## 13. Testing

- **Fixture ACP agent** (`test/fixtures/acp-agent.mjs`), built with the SDK's agent side and driven by a script file: replies with text and thoughts, reports tool calls with diffs, asks for permission, writes through the client, fails on demand. Used for the client, permissions, worktrees and manager tests. The SDK's in-memory connection keeps most tests in-process.
- **Fry as a worker:** an ACP client test drives `fry acp` against the demo and scripted models; an MCP client test calls `fry_run`.
- **Fallback:** a provider that fails before output moves to the next model and logs `model.fallback`; one that fails after output does not.
- **Done-when tests** (section 15) run against fixtures.
- **Real checks:** `opencode acp` and `hermes acp`, both installed here, through `fry agents` and one delegated task each; the Claude Agent backend if the user installs `claude-agent-acp`. Claude and Gemini through Fry's own loop when keys are set.

## 14. Result so far

**Built:** everything in sections 2 to 11 except the items in section 16. 615 tests pass (149 more than before Phase 4, across all packages), and the type check is clean.

### Checked with the real binary

| Check | Result |
|---|---|
| `fry models`, `fry agents`, `fry auth list` | 42 providers and 1,679 models in the catalog; `fry agents` finds `hermes` and `opencode` ready and shows install commands for the rest. `fry models` still starts in about 0.3 s |
| A turn on a real agent | `fry -p --model agent/opencode --mode plan` answered a question about the scratch repo in about 6 s, through ACP |
| The full-screen TUI on an agent | Agent tool cards (`read calc.py · opencode`), the reply, usage and `/agents` drawn correctly |
| Manager mode with a real agent | `fry delegate` with two tasks for opencode and `--check "python3 test_calc.py"`: task 1 (fix a bug) passed and was merged; task 2 (rename a function) failed the check, was retried with the failure output, passed, then hit a merge conflict with task 1 and was kept on its branch. Main stayed clean and its test passed |
| Fallback | A custom provider pointing at a dead port, chained to the demo model: the turn moved to the demo model and logged `model.fallback {reason: "network error"}` |
| Fry as a worker | Fry drove a nested `fry acp` as an agent backend; an MCP client listed `fry_run`, `fry_sessions` and `fry_workflow` from `fry mcp` and ran `fry_run` |
| Hermes | Connected over ACP, but its configured model (`stepfun/step-3.7-flash:free`) is no longer free at its provider, so it answered with that error. Fixing Hermes's own model setting is the user's call |

**Found by the real checks and fixed:**

- **Agents that edit without asking.** opencode, as configured, writes files itself without sending a permission request, so in ask mode its edits went through with no prompt. Fry cannot stop an agent's own writes. It now (1) puts the agent in its own read-only mode while Fry is in plan mode, when the agent offers one (opencode's `mode: plan` setting; ACP session modes named plan, read-only or ask), so plan mode really is read-only; (2) shows a warning, once per session, when an agent changes a file without asking in ask or plan mode; (3) asks before any client-fs write the user has not already allowed for that file this turn (the builder had allowed such writes on the assumption that the agent always asks first). `/rewind` covers all of these through the per-turn checkpoints.
- **Notices drawn twice.** Every logged notice was drawn by both the transcript and the app (a Phase 3 bug that showed up here). Fixed, with a test.
- **Trust.** An untrusted project could set `"model": "agent/…"` in `.fry/settings.json` and so start an outside program; project `checks` (shell commands) were also read without trust. Both now need `fry trust`.
- **Claude without the ACP adapter.** Fry looked only for `claude-agent-acp`, so an installed `claude` showed as "not installed". When the adapter is missing and `claude` is on PATH, Fry now drives `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio --permission-mode manual` (`agents/claude-code.ts`). One claude process serves the session; every edit and command claude wants arrives as a `can_use_tool` request and goes through Fry's mode, rules and approval panel; TodoWrite becomes Fry's todo list; plan mode switches claude to its own plan mode; Esc sends claude's interrupt. Checked with the real claude: a plan-mode turn answered and refused the edit; in ask mode the edit waited for Fry's approval and was applied after it. claude signs in with its own account; Fry never reads its credentials. Its reported cost is claude's own figure.
- **`/model` showed only set-up providers** (three entries here). It now lists every provider (41 without a key, each opening a hidden key prompt), every agent (ready ones selectable, missing ones with their install command), and then the chosen provider's models. Type to filter by name or description.
- **Static start-up text.** The "No API key found" notice was fixed text, shown even when agents were ready. It is now built from what is installed and set up (ready agents, providers with a key), shown only while the demo model is in use, and gone once another model is picked. The model picked in `/model` is remembered in `<data>/state.json` and used next time unless `--model` or the config names one.
- **An agent's own model.** `agent/<id>/<model>` picks the agent's model: claude takes `--model` at start and `set_model` mid-session; ACP agents get `session/set_config_option` on their "model" option (opencode lists about 25). Switching models of the same agent keeps its session and does not compact. `/model` has a third level for this; ACP agents are started briefly (no prompt) to list their models, cached per run. The model the agent reports (claude's init message, the ACP option's value) is shown in the status line, e.g. "Claude Agent · Haiku 5.5".
- **Tokens.** "hi" on `agent/claude` took 26k input tokens (about 40k on a fresh claude). Measured: the user's MCP servers and skills were not the cause; claude's full tool set was. Fry now gives claude its core tools only (Read, Edit, Write, Bash, Glob, Grep, TodoWrite, WebFetch, WebSearch): 10k for the same "hi" in the real app, at no cost to coding work. `"claude": { "tools": "full" }` restores every tool. Fry's own loop sends about 2.3k tokens for "hi" (system prompt 1.9k characters, ten tool schemas 6.4k characters), so it was left as it is.
- **Look.** The status line starts with a `fry` brand mark, then the model by name; the working line's spinner is now a small pan of sizzling oil (bubbles rising and popping, ember to gold); the banner's key line names `/model` and `shift+tab`, and model changes read "Now using the claude agent · Haiku".
- **Setting agents up from inside Fry.** At the user's request, the rule "Fry never installs an agent or runs its login" is replaced by "Fry does either only when the user picks it, shows the exact command first, and hands the terminal over". `/agents` is now a setup hub: each agent shows ready or not installed; enter offers Install (or Install, then sign in), Sign in / Configure (the agent's own command: `claude auth login`, `copilot login`, `codex login`, `opencode auth login`, `gemini`, `qwen`, `goose configure`, `hermes model`), Update, and Use it (then its model). Installs use npm without sudo: global when npm's folder is writable, else `npm install -g --prefix ~/.local` (npm's prefix here is root-owned `/usr/local`). Only Fry's own recipes are run; registry entries are never installed. While the command runs Fry's screen steps aside (`tui.stop({ preserveScreen: true })`), the command talks to the user directly, and Fry comes back after Enter. `fry agents install <id>` and `fry agents login <id>` do the same from the shell. A "needs sign-in" error now points at `/agents`.
- **Providers that a key cannot set up.** `github-copilot` no longer asks for a key that would not work: it sends the user to the Copilot agent's setup. Amazon Bedrock and Vertex AI offer their cloud login (`aws configure`, `gcloud auth application-default login`) and say what else they need; Azure and Cloudflare take a key but say which endpoint variables they also need. Checked in the real app with stand-in `npm` and `copilot` commands on PATH: install, sign-in, return, typing and quitting all worked.
- **Pickers floated in the middle of the screen**, partly hidden in some terminal sizes. Pickers and the key prompt now open in place of the input box at the bottom, like the approval panel, and an approval that arrives meanwhile takes the slot first.
- Agent cards titled only with their kind (`read read`) now show the file; the status bar shows "context kept by the agent" instead of "0% of 0"; the task board and report list tasks in plan order (a test was failing under load because tasks finish in any order).

### Done when

| Criterion | Status |
|---|---|
| Fry delegates two tasks to two different agents, verifies both, and merges only the one that passes | Passes against two fixture agents (`manager.test.ts`). The real delegate run used opencode for both tasks, because claude was not yet usable as a backend then. Both claude and opencode now work here, so this can be rerun with two different agents |
| One workflow runs steps on Claude, Gemini and an external agent in a single run | Covered in tests with scripted models and a fixture agent. Needs Claude and Gemini keys to run for real |
| Killing a provider mid-run moves the step to the fallback model and says so | Passes in tests and with the real binary (a dead endpoint falling back to the demo model) |

### Differences from the design

- **Providers:** 42 of pi-ai's, not "about 50": `openai-codex` (ChatGPT sign-in, 4b) and `typesafe` (no chat models) are left out. Ollama models get a 32k context window because Ollama does not report one.
- **Fallback** also triggers on rejected keys (after every key in the pool was refused) and exhausted quota. Its 5-minute memory stands in for "the rest of the turn", because the provider cannot see turn boundaries. Fallbacks inside compaction and title requests work but are not logged.
- **Key rotation** happens on the first 401/403/429 when another key exists, skipping pi-ai's own retries; the last key keeps them. `auth.json` is written as version 2 and keeps the old one-key map so an older Fry still reads it.
- **Agent backends:** Fry's MCP servers are not passed to agents yet (`mcpServers: []`). The stable ACP protocol has no token counts, so agent usage is the change in the agent's reported cost when it sends one, else zero. `agent(<id>:<kind>)` rules match only agent requests; Fry's `bash(...)`/`edit(...)` rules and PreToolUse hooks do not apply to them. An agent's plan is not restored on resume.
- **Fry as a worker:** both servers take one `WorkerHost` interface. `fry_run`'s "files changed" counts only `write`/`edit` paths. `session/load` resumes the exact id given and does not follow a context handoff.
- **Manager mode:** planning is skipped when tasks are given (`--task`, `--no-split`) rather than whenever there is one task. Merging asks in every mode except `full` (so `auto-edit` asks too); plan mode never merges. A check that fails after a merge undoes it with `git reset --keep`. Only tracked files count as a dirty checkout. Protected paths are `.git`, `.fry`, `.claude`, `.agents`, `.env*` and `.github/workflows`.
- **Workflow shorthands** expand into a one-iteration loop, so their step paths look like `<id>[0].answers.<model>`. `tools:` and `model:` on an `acp:` step are load errors; on a bare agent id they fail when the step runs.
- **`web_fetch`** echoes its `prompt` instead of summarising with a model, and returns a cross-host redirect to the model instead of following it, so permission stays per domain.
- **`/goal`** rounds are fresh child sessions with the goal restated, not turns of the user's own session; at most 20.

### Open

- Run Fry's own loop against real Claude and Gemini models, and the three-vendor workflow from section 15.
- Run the two-agent done-when for real with claude and opencode (both now work here).
- Pass Fry's MCP servers to agents; apply `bash(...)`-style rules to an agent's execute requests.

## 15. Done when

- Fry delegates two tasks to two different agents, verifies both, and merges only the one that passes.
- One workflow runs steps on Claude, Gemini and an external agent in a single run.
- Killing a provider mid-run moves the step to the fallback model and says so.

## 16. Moved to 4b

| Item | Why |
|---|---|
| Sign in with ChatGPT | Needs acceptance on OpenAI's open-source route; untestable without a ChatGPT plan. The Codex backend covers the plan meanwhile |
| GitHub Copilot login | Needs Fry's own registered OAuth app; the Copilot CLI backend covers it meanwhile |
| Agent teams: mailboxes and a kanban view | Manager mode's task board covers the first need; teams need the gateway's messaging (Phase 5) |
| `patch` tool for OpenAI models | Waits for testing with an OpenAI key |
| MCP elicitation in the approval panel | Small; carried from 3b with the other MCP items |
