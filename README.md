# Fry

A coding agent and personal assistant for the terminal. Fry is at **Phase 0** of [PLAN.md](PLAN.md): it streams chat with any major model and logs every message so a session can be resumed and replayed. It has no tools yet, so it cannot read files or run commands.

The design is in [PLAN.md](PLAN.md); the checklist for each phase is in [docs/phases](docs/phases/).

## Run it

Needs Node 24.11 or later and pnpm.

```bash
pnpm install
pnpm build
node packages/cli/dist/main.js
```

With no API key, Fry starts on an offline demo model so you can try the interface. To use a real model, set a key and pick a model:

```bash
export ANTHROPIC_API_KEY=...        # Claude
export GEMINI_API_KEY=...           # Gemini
node packages/cli/dist/main.js --model sonnet
```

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

Options: `-m, --model` (`sonnet`, `opus`, `haiku`, `fable`, `gemini`, `demo`, or any `provider/model-id`) and `-e, --effort` (`off`, `low`, `medium`, `high`, `max`).

Inside a session: `/help`, `/model`, `/effort`, `/new`, `/sessions`, `/usage`, `/thinking`, `/exit`. Esc interrupts a reply and keeps what was written. Typing while Fry works queues the message.

## Configuration

`~/.config/fry/config.json` (all fields optional):

```json
{ "model": "sonnet", "effort": "medium", "cacheRetention": "short" }
```

Sessions are stored in `~/.local/share/fry/fry.db`. Set `FRY_HOME` to keep everything in one directory instead.

## Layout

| Package | Contents |
|---|---|
| `packages/core` | Event log (SQLite), session runner, conversation projection, provider interface. No vendor SDKs |
| `packages/providers` | Model access through [pi-ai](https://github.com/earendil-works/pi): Anthropic, Google, OpenAI, OpenRouter, plus the demo model |
| `packages/tui` | Terminal UI on [pi-tui](https://github.com/earendil-works/pi): banner, streaming Markdown, working indicator, status line, pickers |
| `packages/cli` | The `fry` command |

How a turn works: the user message is appended to the log; the conversation is rebuilt from the log; the model streams deltas to the UI; the final message is appended. The system prompt never changes during a session. Volatile facts such as the date and working directory travel in a user-role `<environment>` note that is re-sent only when they change, so the prompt cache prefix stays byte-identical across turns.

## Development

```bash
pnpm build        # compile all packages
pnpm test         # unit and terminal tests
pnpm typecheck    # sources and tests
```

The terminal tests drive the real UI against a headless xterm and check that streaming never clears the screen and that `fry replay` draws exactly what the live session drew.

## Licence

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
