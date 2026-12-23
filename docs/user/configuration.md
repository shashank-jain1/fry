# Configuration

Fry's settings live in `~/.config/fry/config.json` (with `--profile <name>`, in that profile's folder). Every field is optional. `fry doctor` checks the file and points out unknown keys. Fry itself writes to it only when you pick a model in the welcome picker or a theme with `/theme`.

```json
{
  "model": "sonnet",
  "smallModel": "haiku",
  "mode": "ask",
  "permissions": { "allow": ["bash(pnpm test*)"], "deny": ["read(.env*)"] },
  "theme": "fry"
}
```

## Fields

| Field | Type | Default | What it does |
|---|---|---|---|
| `model` | model ref | the model you last picked, else the first provider with a key, else the demo | The default model. See [models-and-agents.md](models-and-agents.md) |
| `smallModel` | model ref | none | A cheap model for session titles, the guardian (without a `guardian` role) and summaries when `context.summaryModel` is `"small"` |
| `effort` | `off` `low` `medium` `high` `max` | the model's default | How much the model thinks before answering |
| `mode` | `plan` `ask` `auto-edit` `auto` `full` | `ask` | The starting permission mode |
| `permissions` | `{ allow, ask, deny }` lists of rules | none | See [permissions-and-safety.md](permissions-and-safety.md#rules) |
| `questions` | `normal` `few` `never` | `normal` | How freely Fry may ask you things while it works. `never` takes the question and plan tools away |
| `quality` | object, or names in one string | `{ "proof": true }` | What Fry does so that work is right and proven; see [below](#quality) |
| `maxSteps` | number | 100 | Model calls allowed in one turn |
| `cacheRetention` | `short` `long` `none` | `short` | Prompt cache lifetime: about 5 minutes, or about an hour where the provider supports it |
| `budget` | `{ usd, tokens, steps }` | none | Per-session limits; Fry stops and says so when one is reached |
| `context` | object | see below | When to prune old tool output and compact the conversation |
| `checkpoints` | boolean | `true` | Snapshots for `/undo` and `/rewind` |
| `sandbox` | object | on where it works | `enabled`, `network` (`off`, `allowlist`, `on`), `allowDomains`, `write`, `denyRead` |
| `exec` | object | local | Where shell commands run: `{ "backend": "docker" \| "ssh", "docker": {…}, "ssh": {…} }` |
| `fullscreen` | boolean | `true` | `false` draws below your prompt, in the terminal's scrollback (same as `--inline`) |
| `notify` | `false` or `{ minSeconds, approvals }` | on: turns over 30 s, and approvals | Desktop notifications |
| `providers` | object | none | Your own OpenAI- or Anthropic-compatible endpoints |
| `ollama` | boolean | `true` | Look for a local Ollama |
| `fallback` | object | none | Model → models to try when it fails before answering; `"*"` for any model |
| `roles` | object | none | `planner`, `editor`, `reviewer`, `summariser`, `guardian`, `oracle`, `driver` → model |
| `aliases` | object | none | Your own short names for models |
| `claude` | `{ "tools": "fry" \| "lean" \| "full" \| [names] }` | `fry` | `fry`: Claude's models with Fry's prompt and tools. The others run Claude Code itself, with its core tools, all, or those named |
| `agents` | object | none | Extra or overridden ACP agents |
| `checks` | list of commands | none | Commands manager mode runs to verify a task, and Fry runs on a helper's work |
| `helpers` | object | `{ "background": false }` | Helpers that work at the same time; see [below](#helpers). User config only |
| `gateway` | object | none | Telegram, jobs and webhooks; see below |
| `theme` | name | `fry` | `fry`, `fry-light`, `contrast`, `plain`, or one of yours |
| `keybindings` | path | `~/.config/fry/keybindings.json` | The key bindings file |
| `statusLine` | `{ command, position }` | none | Your own status line; `position` is `below` or `replace` |
| `offline` | boolean | `false` | Nothing leaves this computer, the same as `--offline`; see [permissions-and-safety.md](permissions-and-safety.md#offline). User config only |
| `taste` | boolean | `true` | Note, on this computer only, what you change in Fry's code, for `/taste` |
| `updates` | `{ "check": true }` | off | Look for a newer release at most once a day and say so |
| `assistant` | `{ ask, voice, language, pace, names, listen, look, speak, replies, engine, gemini, learn, followUpSeconds, model, apps }` | none | Hey Fry, the voice assistant; `fry hey setup` asks for most of it. User config only; see [hey-fry.md](hey-fry.md#settings) |
| `live` | `{ apps, blackout, access, journal, maxActions, previewMs, voice }` | none | Fry Live: default apps, apps and window titles never read, what may be done in each app, the list of what was done, the action limit, the overlay's preview time, and voice (mode, wake word, spoken replies, speech to text). User config only; see [live.md](live.md#settings) |
| `search` | `{ "searxng": "http://localhost:8080" }` | none | Your own SearXNG for web searches; its settings must allow the `json` format. Or save a Brave key with `fry auth set brave`. User config only |
| `mcpServers`, `hooks` | objects | none | See [extending.md](extending.md) |

### `quality`

Each can be switched on alone. As a string: `"sendBack,checks"`, `"review:15"` (changes over 15 lines), `"all"` or `"none"`. For one session: `fry --quality sendBack,checks`. A project's `.fry/settings.json` may set it once you ran `fry trust` there.

| Field | Meaning |
|---|---|
| `proof` | The line under a reply that says [what was checked](getting-started.md#what-was-checked) |
| `sendBack` | When code changed and nothing shows that it works, or a check failed and the reply does not say so, the work goes back to the model. Once a turn |
| `checks` | After a change, run the project's type checker or a syntax check, and tell the model what is **new**. Runs only where the command would run without asking |
| `stuck` | Notice the same error three times, edits that undo each other, or ten steps without progress. First a note to the model, then the `oracle` role if you set one, then a question to you |
| `review` | Changes over 150 lines or 5 files are looked at by a second model that sees only your request and the change. `{ "lines": 80, "files": 3 }` sets the limits. Uses the `reviewer` role's model if set. In our measurements the only one that seemed to help on hard tasks, for about 70% more cost and nearly twice the time, with `{ "lines": 15 }` |
| `format` | Run the project's formatter on the changed files at the end of a turn |
| `commands` | Tell the model the project's commands at the start |
| `habits` | Four short skills: fixing a bug, adding a feature, renaming, upgrading |
| `profile` | `auto` works differently with small models (always a plan, sent back up to twice). `small` or `strong` sets it yourself, `off` |

What is on by default was decided by [measuring](../phases/phase-12-better-code.md#14-results).

### `helpers`

See [Helpers](models-and-agents.md#helpers) for what they do.

| Field | Default | Meaning |
|---|---|---|
| `background` | `false` | Fry goes on while helpers work, and each one that edits gets its own copy of the project. `/helpers on` does it for one session |
| `atOnce` | 4 | How many work at the same time |
| `agentsAtOnce` | 2 | How many of those may run on an agent backend such as `agent/claude`, because they share your plan's limits |
| `share` | 0.25 | With a `budget`: the share of the money left that one helper may spend |
| `models` | none | A model by helper: `{ "explore": "gemini-flash", "general": "agent/claude" }` |
| `isolation` | `copy` | `none`: helpers that edit share your folder, one at a time |
| `stuckAfter` | 5 | Minutes without a sign of life before a helper is marked as stuck |

### `context`

| Field | Default | Meaning |
|---|---|---|
| `pruneAt` | 0.5 | Share of the usable window at which old tool output starts being cleared |
| `precomputeAt` | 0.7 | When a summary starts being prepared in the background |
| `compactAt` | 0.85 | When the conversation is replaced by the summary plus recent turns |
| `keepTail` | 0.2 | Share of the window kept word for word through a compaction |
| `handoffAfter` | 3 | Compactions before the session hands off to a fresh one |
| `summaryModel` | `same` | `small` uses `smallModel` for summaries when the cache is cold |

### `gateway`

| Field | Default | Meaning |
|---|---|---|
| `cwd` | home folder | Where chat sessions start |
| `mode` | `ask` | Permission mode for chat sessions |
| `model` | the model last used | Model for chat sessions |
| `approvalTimeout` | 600 | Seconds before an unanswered approval is denied |
| `folders` | none | Extra folders `/cd` may switch to, besides trusted ones |
| `webhooks` | none | `port`, `host` (default 127.0.0.1) and `hooks`; see [assistant.md](assistant.md#webhooks) |

## Project settings

A project's `.fry/settings.json` uses the same format for `model`, `mode`, `roles`, `checks` and `permissions`. Until you run `fry trust` in that folder, only `deny` and `ask` rules, `roles` and `model` apply, and neither of the last two may name an agent (`agent/…`). `exec`, `statusLine`, `theme` and `keybindings` are never read from a project.

## Environment variables

| Variable | Effect |
|---|---|
| `FRY_HOME` | Keep config, keys and data in one folder instead of `~/.config/fry` and `~/.local/share/fry` |
| `FRY_PROFILE` | Same as `--profile` |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, … | Provider keys; they win over saved ones |
| `FRY_RG` | Use this ripgrep binary instead of the bundled one |
| `NO_COLOR` | Use the `plain` theme |
| `EDITOR`, `VISUAL` | The editor `/memory edit` opens |

## Files

| Path | Holds |
|---|---|
| `~/.config/fry/config.json` | Settings |
| `~/.config/fry/auth.json` | Saved keys (mode 600) |
| `~/.config/fry/mcp-auth.json` | Logins to MCP servers (mode 600) |
| `~/.config/fry/mcp-tools.json` | Fingerprints of what MCP tools say about themselves |
| `~/.config/fry/USER.md`, `MEMORY.md`, `SOUL.md`, `memory/` | Memory |
| `~/.config/fry/themes/`, `keybindings.json` | Themes and keys |
| `~/.local/share/fry/fry.db` | Every session's log |
| `~/.local/share/fry/checkpoints/` | Snapshots for `/undo` |
| `~/.local/share/fry/evals/` | Eval results |
| `~/.local/share/fry/state.json` | The last model picked, and similar small state |
