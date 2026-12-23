# Fry

A coding agent and personal assistant for the terminal. Fry reads and edits files, searches code and runs commands, shows each tool call as it happens, asks before anything risky (or lets a guardian model decide in auto mode), and logs every step so a session can be resumed, replayed and measured. It works with about 40 model providers, local Ollama models, and coding agents already on your machine (Claude Code, opencode, Copilot and anything that speaks ACP). As a personal assistant it remembers what you tell it, can be reached from Telegram, and runs jobs on a schedule or when a webhook arrives.

**The user guide is in [docs/user](docs/user/README.md).** The design is in [PLAN.md](PLAN.md), and each phase's design doc is in [docs/phases](docs/phases/). Fry is at **Phase 11** (talking to Fry while it works, its questions and its plans).

## Install

One command, and nothing is needed beforehand. On macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh
```

Then open a new terminal and run `fry`. Nothing appears? See [the install command seems to freeze](docs/user/troubleshooting.md#common-problems).

On Windows 10 or 11, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/shashank-jain1/fry/main/install.ps1 | iex
```

No sudo and no administrator; every download is checked against its published checksum. Without Node 24.11 or later, the installer brings its own copy, used by Fry alone. To remove Fry: the same command with `sh -s -- --uninstall` at the end (Windows: set `$env:FRY_UNINSTALL=1` first). The first run shows what it found on your machine (installed agents, providers with keys, Ollama) and lets you pick, add a key, or try the offline demo. `fry doctor` checks your setup; `fry update` updates. See [getting started](docs/user/getting-started.md).

From source (needs Node 24.11 or later and pnpm):

```bash
pnpm install && pnpm build
ln -s "$PWD/packages/cli/dist/main.js" ~/.local/bin/fry
```

## Commands

| Command | What it does |
|---|---|
| `fry [prompt]` | Interactive session, optionally sending a first message |
| `fry -p <prompt>` | Print one reply and exit; also reads stdin. `--json` prints every event |
| `fry -c` / `fry -r <id>` | Continue the latest session here / resume one by id |
| `fry sessions` | Recent sessions in this directory (`--all` for every directory) |
| `fry replay [id]` | Print a session from the log |
| `fry models` | Models from providers that have a key (`--all` for every provider, `--refresh` to pull models.dev) |
| `fry auth set\|add\|list\|remove` | Manage saved API keys; `add --label name` adds another key to a provider's pool |
| `fry agents` | Coding agents Fry can drive (`--refresh` downloads the ACP registry); `fry agents install <id>` and `fry agents login <id>` set one up |
| `fry delegate <goal>` | Manager mode: split a goal into tasks for agents in git worktrees, verify each, merge what passes |
| `fry gui [folder]` | Open Fry in its own window; starts `fry serve` in the background if needed. See [the GUI](docs/user/gui.md) |
| `fry live [instruction] --apps a,b` | Let Fry see and use these apps on the screen (`--apps all`, `--test-session`, `--forget`, `--voice`, `--install-overlay`; `fry live log`, `fry live stats`). See [Fry Live](docs/user/live.md) |
| `fry serve` | Serve the GUI on 127.0.0.1 and print its sign-in link (`--port`, `--host`; `fry serve stop`) |
| `fry acp` / `fry mcp` | Run Fry as an ACP agent (for Zed, JetBrains or another manager) or as an MCP server |
| `fry routine [show\|ok\|remove <name>]` | Things Fry does the same way each time, without a model |
| `fry export [id]` | Write a session as Markdown (`--format json` for raw events, `-o file`); `--receipt` writes what changed and how it was checked, for a pull request |
| `fry extensions` | Skills, commands, agents, hooks and MCP servers found for this folder |
| `fry workflow list\|run\|resume\|runs\|show` | Run workflows; `run <name> key=value …`, `resume <run-id>` |
| `fry trust [path]` | Let a folder's settings allow tools, run hooks and start MCP servers |
| `fry search <words>` | Search every past session (stemmed, best match first) |
| `fry memory` | What Fry remembers (`path` shows the files, `forget <words>` removes an entry) |
| `fry gateway` | Run Fry for Telegram, scheduled jobs and webhooks; `setup`, `pending`, `pair <code>`, `revoke`, `status`, `--print-service` |
| `fry cron add "<when>" "<prompt>"` | Schedule a prompt (`"every weekday at 9am"`, `"in 20 minutes"`, cron syntax); `brief`, `list`, `rm`, `pause`, `resume`, `run`, `log` |
| `fry night <list> --budget <usd>` | Work through a list of tasks, each in its own copy of the project; `fry night` is the report, with `show`, `yes`, `no` and `go` |
| `fry here` | Go on here with the session open on your phone, in the browser or by voice |
| `fry offline` | What leaves this computer; `--offline` keeps everything on it |
| `fry profiles` | List profiles; `--profile <name>` keeps separate config, keys, memory, chats and jobs |
| `fry doctor` | What works, what does not, and how to fix it |
| `fry update [check\|rollback]` | Update Fry, after asking; `rollback` goes back a version |
| `fry eval run\|report\|replay\|tasks` | Run the task set against Fry and other agents, compare runs, replay a session against today's tools |

Options: `-m, --model` (`sonnet`, `opus`, `haiku`, `fable`, `gemini`, `demo`, any `provider/model-id`, `ollama/<name>`, `role:<role>` or `agent/<id>`), `-e, --effort` (`off`, `low`, `medium`, `high`, `max`), `--mode` (`ask`, `auto-edit`, `auto`, `full`, `plan`), `--exec` (`local`, `docker`, `ssh:<host>`) and `--inline`.

Fry uses the whole terminal window: the conversation scrolls in its own area and the input box stays at the bottom. When you quit, the conversation is printed to your normal terminal. `--inline`, or `"fullscreen": false` in the config, draws below your prompt instead, in the terminal's own scrollback.

Inside a session: `/help`, `/model`, `/effort`, `/mode`, `/todos`, `/new`, `/sessions`, `/usage`, `/receipt`, `/change`, `/taste`, `/night`, `/phone`, `/here`, `/offline`, `/project`, `/thinking`, `/extensions`, `/workflow`, `/agents`, `/memory`, `/remember`, `/gateway`, `/delegate`, `/helpers`, `/goal`, `/review`, `/security-review`, `/theme`, `/keys`, `/doctor`, `/remote`, `/live`, `/routine`, `/try`, `/voice`, `/exit`, plus your own commands and skills as `/name`.

- **Esc** interrupts the model and any running tools; work so far is kept.
- **Mouse wheel, PageUp/PageDown, Home/End** scroll the conversation; **Ctrl+Shift+F** searches it. Dragging selects text and copies it to the clipboard.
- **Shift+Tab** cycles the permission mode.
- **`!command`** runs a shell command yourself; Fry sees the output with your next message.
- **`@path`** attaches a file to your message.
- Typing while Fry works sends the message at the next step.

## Tools and permissions

Fry's tools are `read` (text, PDFs and notebooks), `write`, `edit` (up to 30 edits in one call), `grep`, `glob`, `bash`, `job` (servers and watchers in the background), `todo`, `repo_map`, `web_fetch`, `page` (tries the web page it builds, in an installed Chrome, Edge or Chromium with an empty profile), `task` (subagents, including the built-in `oracle` and `librarian`), `session_search`, and, when configured, `web_search`, `skill`, `mcp_search` and `mcp_call`. Search uses a bundled copy of ripgrep, so nothing extra needs installing (set `FRY_RG` to use another binary). Calls that only read run in parallel; edits to different files run together; shell commands run one at a time.

| Mode | Reads | Edits | Commands |
|---|---|---|---|
| `plan` | yes | no | read-only commands only |
| `ask` (default) | yes | asks | asks, except read-only commands such as `ls` or `git status` |
| `auto-edit` | yes | yes, inside the project | runs sandboxed commands; asks about the rest |
| `auto` | yes | yes, inside the project | as auto-edit, but a guardian model reviews what would be asked: allows, blocks, or passes it to you |
| `full` | yes | yes | yes |
| `unrestricted` | yes | yes | yes, with no exceptions; only through `fry --unrestricted` or `/mode unrestricted yes` |

Some commands are refused in every mode but `unrestricted`, such as recursively deleting the home folder or formatting a disk. Add your own rules to the config:

```json
{
  "permissions": {
    "allow": ["bash(pnpm test*)", "edit(src/**)"],
    "deny": ["read(.env*)", "bash(curl*)"]
  }
}
```

With `-p`, nobody can answer an approval prompt, so calls that need one are refused; use `--mode` or allow rules for scripted runs.

Fry reads `AGENTS.md` (or `CLAUDE.md`) from `~/.config/fry/` and from the repository root down to the current folder, and sends it with the first message.

## Extending Fry

Fry reads the same files as Claude Code, so existing setups work unchanged. `fry extensions` (or `/extensions`) shows what was found.

| What | Where | How it is used |
|---|---|---|
| Skills | `.fry/skills/<name>/SKILL.md`, `.claude/skills/…`, `.agents/skills/…`, and the same under `~/.config/fry`, `~/.claude`, `~/.agents` | Listed by name for the model, which loads one when it needs it; also `/name` |
| Commands | `.fry/commands/*.md`, `.claude/commands/*.md` | `/name args`; `$ARGUMENTS` and `$1`… are filled in |
| Agents | `.fry/agents/*.md`, `.claude/agents/*.md` | The model can hand work to them; each has its own prompt, tools and model |
| Hooks | `hooks` in `.claude/settings.json`, `.fry/settings.json`, `~/.config/fry/config.json` | Shell commands around tool calls, prompts and stops, with Claude Code's JSON and exit-code contract |
| MCP servers | `.mcp.json`, `mcpServers` in `~/.config/fry/config.json` | stdio and HTTP servers, with sign-in in the browser (`fry mcp login <server>`); their tools cost almost no prompt space until the model searches for them |
| Workflows | `.fry/workflows/*.yaml` (or `.mjs` scripts) | Steps with their own agent, model, tools and budget; loops, parallel steps, gates; resumable |

Hooks, project MCP servers and script workflows run code, so a project's own copies load only after `fry trust`. Skills, commands and agents load anywhere, because they can only ask the model to do things, and every action still goes through the permission check.

A workflow looks like this:

```yaml
name: fix
inputs:
  bug: { type: string, required: true }
steps:
  - id: plan
    agent: explore
    model: sonnet
    prompt: "Find the cause of: {{ inputs.bug }}"
  - id: loop
    loop:
      max: 3
      until: "{{ steps.test.ok }}"
      steps:
        - id: fix
          agent: general
          prompt: "Fix it. Plan: {{ steps.plan.output }} {{ steps.test.output }}"
        - id: test
          run: { tool: bash, args: { command: "npm test" } }
```

`fry workflow run fix bug="dates off by one"` runs it. Ctrl+C (or Esc in the TUI) stops it, and `fry workflow resume <run>` continues without repeating finished steps. Three workflows are built in: `plan-implement-review`, `research` and `bugfix`. The full design is in [docs/phases/phase-3-extensibility.md](docs/phases/phase-3-extensibility.md).

## Models and agents

Any provider pi-ai supports works with its usual API key: Anthropic, Google, OpenAI, OpenRouter, Groq, Mistral, xAI, DeepSeek, Cerebras, Fireworks, Together, Bedrock, Vertex, Azure and more. A running Ollama is picked up automatically as `ollama/<model>`. Your own OpenAI-compatible endpoint goes in the config:

```json
{
  "providers": { "work": { "api": "openai-completions", "baseUrl": "https://llm.example.com/v1", "apiKeyEnv": "WORK_KEY", "models": [{ "id": "qwen3-coder" }] } },
  "fallback": { "anthropic/claude-sonnet-5-5": ["google/gemini-3.8-flash"] },
  "roles": { "planner": "opus", "reviewer": "gemini", "summariser": "haiku" }
}
```

- **Fallback:** if a model fails before it has written anything (down, overloaded, rate-limited), the request moves to the next model in its chain, and Fry says so.
- **Key pools:** `fry auth add anthropic --label work` adds a second key; a rate-limited key rests while the next one is used.
- **Roles:** workflows and `--model role:planner` pick models by role, so the same workflow runs on any setup. Compaction uses the `summariser`.
- **Switching** with `/model` mid-session compacts a long conversation first, so the new model starts from a summary.
- **`/model`** lists every provider and agent Fry knows, set up or not. Pick a provider to choose one of its models, or to type its key in first (hidden, saved to Fry's key file). Pick an agent to choose its own model (`agent/claude/opus`, `agent/opencode/<model>`), or to see its install command when it is missing. The model you pick is used again next time, unless `--model` or the config names one.

**Agent backends.** `fry agents` lists the coding agents installed on your machine that speak the Agent Client Protocol, plus your installed `claude` (Claude Code), which Fry drives through its own headless mode. `--model agent/claude` (or picking it in `/model`) makes that agent the model for the session: each turn runs on it, under Fry's screen, log, todo panel and permission prompts. `/agents` sets them up without leaving Fry: pick an agent to install it (npm, no sudo), sign in with its own login, or make it the model. Fry shows each command before it runs and hands the terminal to it, so the agent's sign-in talks to you directly; Fry never reads its credentials. GitHub Copilot is used this way, through the Copilot CLI (`agent/copilot`), since it signs in through GitHub rather than with a key. For `claude`, only its models and your sign-in are used: the prompt, tools and permissions are Fry's own, and "hi" costs about 6k input tokens. `"claude": { "tools": "lean" }` (or `"full"`) in the config runs Claude Code itself instead. Agents run with your rights: Fry checks what they ask it, but an agent whose own settings allow edits can change files without asking. Fry tells you when that happens, `/rewind` undoes it, and plan mode switches the agent into its own read-only mode where it has one.

**Helpers.** Fry hands parts of a task to helpers. With `/helpers on` it goes on meanwhile: each one that edits works in its own copy of the project, and its work comes into your folder only when the checks pass or you say so. You can open one, talk to it and stop it. [More](docs/user/models-and-agents.md#helpers).

**Manager mode.** `fry delegate "add retries; add a --verbose flag" --agents opencode,claude --check "pnpm test" --review` asks the planner to split the goal, gives each task to an agent in its own git worktree, then verifies each one itself: the diff, your checks, and optionally a second model's review. Tasks that pass are merged one at a time with the checks re-run after each; failed ones stay on their `fry/…` branch. In ask mode every merge waits for your approval. `/delegate` does the same in the TUI with a live task board.

## GUI

`fry gui [folder]` opens Fry in a window of its own. It has the conversation with streaming Markdown, tool cards and diffs, approval cards, the todo panel, the status bar and every slash command, on the same sessions as the terminal. It also has a task board for manager runs and a workflow viewer and editor. `fry serve` serves the same client to any browser on 127.0.0.1 behind a sign-in link. `/remote` inside `fry` shares the terminal's session with a browser or, with a QR code, a phone. Only one Fry writes to a session at a time; the others watch it read-only and can take over when it is free. A VS Code extension in `packages/vscode` puts the chat in the side bar over `fry acp`. See [the GUI](docs/user/gui.md).

`fry live --apps files,firefox` (or `/live files,firefox` inside `fry`) lets Fry use apps on a Mac (macOS 14 or later), on Windows 10 or 11, or on a GNOME Wayland desktop. It reads each app's controls through the accessibility tree, as a screen reader does, and acts on them in checked batches of up to 20 steps, so filling in a form is one model call. Moving the mouse or typing pauses it at once. It always asks before anything that sends, deletes, pays or changes settings, even in `full` mode. It never reads password fields or password managers, and it keeps no pictures of the screen. `--test-session` runs it in a private, invisible GNOME session instead of your desktop. Each step is marked on the screen before it happens, and the menu bar shows what Fry is doing (on GNOME, once `fry live --install-overlay` has added the overlay). With `--voice` you can talk to it, correct it mid-task, and answer its questions with "yes" or "no". It also works from the GUI, from your phone through the gateway (owner only), and in workflow steps. See [Fry Live](docs/user/live.md).

## Personal assistant

**Hey Fry.** Say "Hey Fry" and light runs around the edge of your screen: Fry is listening. It opens and uses your apps, controls the sound and music, sets timers, runs commands, looks things up and answers aloud. After an order it says nothing; speak over it and it listens, press Esc or say "bye" and it is gone. It learns from what you say to it, on your computer, and can understand you with Gemini Live if you choose that. Unless you choose otherwise, it asks out loud only before it sends, deletes, pays, installs, changes security settings or runs a command it does not know to be harmless. Its name is heard on your own computer; nothing said while it sleeps leaves it. `fry hey setup` gets what voice needs and asks for the voice, the name and how freely it may work, `fry hey` starts it, and `fry shortcuts install` adds icons for Fry and Hey Fry, a hotkey and, with `--login`, a start at login. See [Hey Fry](docs/user/hey-fry.md).

**Memory.** Fry keeps what it should remember in plain Markdown files you can read and edit: `USER.md` (about you), `MEMORY.md` (notes and facts; long facts get their own file under `memory/`), and a memory per project folder kept in Fry's data folder. Each new session gets them as a snapshot; the model saves to them with its `memory` tool, and you can with `/remember <text>` (which also works with agent backends and in chat). Entries that look like instructions or secrets are refused. `/memory` shows them and `/memory edit user` opens one in your editor. `SOUL.md` sets Fry's personality. Anything never saved can still be found: `fry search` and the `session_search` tool look through every past session.

**Telegram.** Create a bot with @BotFather, then run `fry gateway setup` (or `/gateway` in Fry) to paste its token, and `fry gateway` to start. Nobody can use the bot until you approve them: a stranger gets a pairing code, which you approve with `fry gateway pair <code>` or from `/gateway`. Each chat has its own session. Progress is edited into one message as Fry works, approval requests arrive as Allow / Deny buttons (denied after 10 minutes without an answer), and `/new`, `/stop`, `/status`, `/model`, `/mode`, `/cd`, `/memory`, `/remember`, `/jobs`, `/approve`, `/deny` and `/resume` work in the chat. `fry gateway --print-service` prints a systemd or launchd unit if you want it always running.

**Scheduled jobs.** `fry cron add "every weekday at 9am" "summarise my open PRs"` (or just ask Fry in chat: "remind me every evening to…"). Each run is a fresh session in plan mode with a $0.50 budget unless the job says otherwise, and its reply goes to your Telegram chat, or to a desktop notification. A run with nothing to report answers `[SILENT]` and sends nothing. Jobs run while `fry gateway` is running; a run missed by less than two hours runs once when it starts. `fry cron brief "every day at 8am"` sets up a daily brief.

**Webhooks.** With `gateway.webhooks` in the config, `POST /hooks/<name>` (signed with HMAC-SHA256; GitHub's `X-Hub-Signature-256` works) starts a run or a workflow and delivers the result. It listens on 127.0.0.1 unless you change `host`; the event body reaches the model as untrusted data.

## Configuration

`~/.config/fry/config.json` (all fields optional):

```json
{ "model": "sonnet", "effort": "medium", "mode": "ask", "maxSteps": 100, "cacheRetention": "short", "fullscreen": true, "permissions": {} }
```

A project's `.fry/settings.json` can add `deny` and `ask` rules and set `roles`. Its `allow` rules, `mode`, `checks`, an agent backend as its `model`, and any project hooks and MCP servers are ignored until you run `fry trust` in that folder, so a cloned repository cannot grant itself access or start programs.

Sessions are stored in `~/.local/share/fry/fry.db`. Set `FRY_HOME` to keep everything in one directory instead.

The gateway's settings go under `"gateway"`: `cwd` (where chat sessions start, default your home folder), `mode` (default `ask`), `model`, `approvalTimeout` (seconds, default 600), `folders` (extra folders `/cd` may switch to) and `webhooks` (`port`, `host`, and `hooks` with a `secret` such as `"env:GITHUB_HOOK_SECRET"`, a `prompt` or `workflow`, `cwd`, `mode`, `deliver` and `budget`).

## Layout

| Package | Contents |
|---|---|
| `packages/core` | Event log (SQLite), agent loop, tools, scheduler, permission engine, conversation projection, provider interface. No vendor SDKs |
| `packages/providers` | Model access through [pi-ai](https://github.com/earendil-works/pi): about 40 providers, custom endpoints, Ollama, key pools, plus the demo model |
| `packages/tui` | Terminal UI on [pi-tui](https://github.com/earendil-works/pi): streaming Markdown, tool cards with live output and diffs, todo panel, approval panel, status line, pickers |
| `packages/cli` | The `fry` command, and the GUI server (`src/serve`) |
| `packages/web` | The GUI client: plain TypeScript and DOM, no framework or bundler, served by `fry serve` |
| `packages/vscode` | The VS Code extension: a side bar view over `fry acp`. `node scripts/package-vscode.mjs` builds the `.vsix` |

How a turn works: the user message is appended to the log. Each step rebuilds the conversation from the log and streams the model's reply. A tool call starts as soon as its arguments are complete, often before the reply ends; results are logged in the order the model asked, and the model is called again until it answers without tools. The system prompt and tool list never change during a session. Volatile facts such as the date, working directory and permission mode travel in a user-role `<environment>` note that is re-sent only when they change, so the prompt cache prefix stays byte-identical across turns.

## Development

```bash
pnpm build        # compile all packages
pnpm test         # unit and terminal tests
pnpm typecheck    # sources and tests
```

The terminal tests drive the real UI against a headless xterm and check that streaming never clears the screen and that `fry replay` draws exactly what the live session drew. `fixtures/seeded-bug` is a small project with a failing test, used to check that Fry can fix a bug end to end.

## Licence

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
