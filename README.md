# Fry

A coding agent and personal assistant for the terminal. Fry is at **Phase 1** of [PLAN.md](PLAN.md): it reads and edits files, searches code and runs commands, shows each tool call as it happens, asks before anything risky, and logs every step so a session can be resumed and replayed.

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

To get a `fry` command, add an alias: `alias fry="node $PWD/packages/cli/dist/main.js"`.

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

Options: `-m, --model` (`sonnet`, `opus`, `haiku`, `fable`, `gemini`, `demo`, or any `provider/model-id`), `-e, --effort` (`off`, `low`, `medium`, `high`, `max`) and `--mode` (`ask`, `auto-edit`, `full`, `plan`).

Inside a session: `/help`, `/model`, `/effort`, `/mode`, `/todos`, `/new`, `/sessions`, `/usage`, `/thinking`, `/exit`.

- **Esc** interrupts the model and any running tools; work so far is kept.
- **Shift+Tab** cycles the permission mode.
- **`!command`** runs a shell command yourself; Fry sees the output with your next message.
- **`@path`** attaches a file to your message.
- Typing while Fry works sends the message at the next step.

## Tools and permissions

Fry has seven tools: `read`, `write`, `edit`, `grep`, `glob`, `bash` and `todo`. Search uses a bundled copy of ripgrep, so nothing extra needs installing (set `FRY_RG` to use another binary). Calls that only read run in parallel; edits to different files run together; shell commands run one at a time.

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

## Configuration

`~/.config/fry/config.json` (all fields optional):

```json
{ "model": "sonnet", "effort": "medium", "mode": "ask", "maxSteps": 100, "cacheRetention": "short", "permissions": {} }
```

A project's `.fry/settings.json` can add `deny` and `ask` rules. Its `allow` rules and `mode` are ignored until workspace trust arrives in Phase 2, so a cloned repository cannot grant itself access.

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
