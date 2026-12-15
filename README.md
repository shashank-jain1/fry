# Fry

A coding agent and personal assistant for the terminal. Fry is at **Phase 3** of [PLAN.md](PLAN.md). It reads and edits files, searches code and runs commands, shows each tool call as it happens, asks before anything risky, and logs every step so a session can be resumed and replayed. It also keeps long sessions cheap through compaction and caching, and can undo its changes. It can be extended with skills, commands, agents, hooks and MCP servers (Claude Code's formats work unchanged), and it runs multi-step workflows that can be stopped and resumed.

The design is in [PLAN.md](PLAN.md); the checklist for each phase is in [docs/phases](docs/phases/).

## Run it

Needs Node 24.11 or later and pnpm.

```bash
pnpm install
pnpm build
node packages/cli/dist/main.js
```

With no API key, Fry starts on an offline demo model so you can try the interface; ask it to "look around this repo" to see tools at work. To use a real model, save a key (or set it in the environment) and pick a model:

```bash
node packages/cli/dist/main.js auth set anthropic   # or google; input is hidden
node packages/cli/dist/main.js --model sonnet
```

Saved keys go in `~/.config/fry/auth.json`, readable only by you. `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY` and `OPENROUTER_API_KEY` in the environment take priority.

To get a `fry` command, link it into a folder on your `PATH` (here `~/.local/bin`); after code changes, `pnpm build` is enough:

```bash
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
| `fry models` | Model aliases, providers and which keys are set |
| `fry auth set\|list\|remove` | Manage saved API keys |
| `fry export [id]` | Write a session as Markdown (`--format json` for raw events, `-o file`) |
| `fry extensions` | Skills, commands, agents, hooks and MCP servers found for this folder |
| `fry workflow list\|run\|resume\|runs\|show` | Run workflows; `run <name> key=value …`, `resume <run-id>` |
| `fry trust [path]` | Let a folder's settings allow tools, run hooks and start MCP servers |

Options: `-m, --model` (`sonnet`, `opus`, `haiku`, `fable`, `gemini`, `demo`, or any `provider/model-id`), `-e, --effort` (`off`, `low`, `medium`, `high`, `max`), `--mode` (`ask`, `auto-edit`, `full`, `plan`) and `--inline`.

Fry uses the whole terminal window: the conversation scrolls in its own area and the input box stays at the bottom. When you quit, the conversation is printed to your normal terminal. `--inline`, or `"fullscreen": false` in the config, draws below your prompt instead, in the terminal's own scrollback.

Inside a session: `/help`, `/model`, `/effort`, `/mode`, `/todos`, `/new`, `/sessions`, `/usage`, `/thinking`, `/extensions`, `/workflow`, `/review`, `/security-review`, `/exit`, plus your own commands and skills as `/name`.

- **Esc** interrupts the model and any running tools; work so far is kept.
- **Mouse wheel, PageUp/PageDown, Home/End** scroll the conversation; **Ctrl+Shift+F** searches it. Dragging selects text and copies it to the clipboard.
- **Shift+Tab** cycles the permission mode.
- **`!command`** runs a shell command yourself; Fry sees the output with your next message.
- **`@path`** attaches a file to your message.
- Typing while Fry works sends the message at the next step.

## Tools and permissions

Fry's tools are `read` (text, PDFs and notebooks), `write`, `edit`, `grep`, `glob`, `bash`, `todo`, `repo_map`, `task` (subagents), `session_search`, and, when configured, `skill`, `mcp_search` and `mcp_call`. Search uses a bundled copy of ripgrep, so nothing extra needs installing (set `FRY_RG` to use another binary). Calls that only read run in parallel; edits to different files run together; shell commands run one at a time.

| Mode | Reads | Edits | Commands |
|---|---|---|---|
| `plan` | yes | no | read-only commands only |
| `ask` (default) | yes | asks | asks, except read-only commands such as `ls` or `git status` |
| `auto-edit` | yes | yes, inside the project | asks, except read-only commands |
| `full` | yes | yes | yes |

Some commands are refused in every mode, such as recursively deleting the home folder or formatting a disk. Add your own rules to the config:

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
| MCP servers | `.mcp.json`, `mcpServers` in `~/.config/fry/config.json` | stdio and HTTP servers; their tools cost almost no prompt space until the model searches for them |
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

## Configuration

`~/.config/fry/config.json` (all fields optional):

```json
{ "model": "sonnet", "effort": "medium", "mode": "ask", "maxSteps": 100, "cacheRetention": "short", "fullscreen": true, "permissions": {} }
```

A project's `.fry/settings.json` can add `deny` and `ask` rules. Its `allow` rules and `mode`, and any project hooks and MCP servers, are ignored until you run `fry trust` in that folder, so a cloned repository cannot grant itself access.

Sessions are stored in `~/.local/share/fry/fry.db`. Set `FRY_HOME` to keep everything in one directory instead.

## Layout

| Package | Contents |
|---|---|
| `packages/core` | Event log (SQLite), agent loop, tools, scheduler, permission engine, conversation projection, provider interface. No vendor SDKs |
| `packages/providers` | Model access through [pi-ai](https://github.com/earendil-works/pi): Anthropic, Google, OpenAI, OpenRouter, plus the demo model |
| `packages/tui` | Terminal UI on [pi-tui](https://github.com/earendil-works/pi): streaming Markdown, tool cards with live output and diffs, todo panel, approval panel, status line, pickers |
| `packages/cli` | The `fry` command |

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
