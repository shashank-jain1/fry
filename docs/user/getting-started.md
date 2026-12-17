# Getting started

## Install

Fry needs **Node.js 24.11 or newer** (it uses Node's built-in SQLite). Check with `node --version`; if it is older, install a current Node from [nodejs.org](https://nodejs.org) or with nvm, fnm or your package manager.

```bash
curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh
```

What the installer does:

- downloads the latest release tarball and `SHA256SUMS` from GitHub and refuses to install if the checksum does not match;
- unpacks it to `~/.local/share/fry/app/<version>` and points `~/.local/share/fry/app/current` at it;
- links `~/.local/bin/fry`, and tells you if that folder is not on your `PATH`.

Settings for the installer, as environment variables:

| Variable | Effect |
|---|---|
| `FRY_VERSION=0.1.0` | Install that version instead of the latest |
| `FRY_PREFIX=/opt/fry` | Install under another folder (`$FRY_PREFIX/share/fry/app`, `$FRY_PREFIX/bin/fry`) |
| `FRY_TARBALL=./fry-0.1.0.tar.gz` | Install from a file you already have (offline); its `SHA256SUMS` is used if it sits next to it |

To update later: `fry update` (see [Updating](#updating)).

### From source

```bash
git clone https://github.com/shashank-jain1/fry && cd fry
pnpm install && pnpm build
ln -s "$PWD/packages/cli/dist/main.js" ~/.local/bin/fry
```

After pulling changes, `pnpm build` is enough; `fry update` does the pull, install and build for you, after showing the commands.

## Pick a model

The first time you run `fry`, a welcome picker lists only what is really on your machine:

- **Coding agents that are installed** (Claude Code, opencode, GitHub Copilot CLI, Hermes, …). Fry drives the agent as its model, with the agent's own sign-in. No API key needed.
- **Providers that already have a key** in your environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, …).
- **Local Ollama**, if it is running.
- **Add an API key…**, which opens the provider list. The key is typed hidden and saved in `~/.config/fry/auth.json`, readable only by you.
- **Try the offline demo**: no key, no network. Esc does the same.

Your choice is saved as `"model"` in `~/.config/fry/config.json`. Change it any time with `/model`, or for one run with `--model`:

```bash
fry --model sonnet              # an alias
fry --model openai/gpt-5.5      # provider/model
fry --model agent/claude/haiku  # Claude Code, on its haiku model
fry --model ollama/qwen3        # a local model
```

`fry models` lists models from providers that have a key; `fry agents` lists agents.

## The screen

Fry uses the whole terminal. The conversation scrolls above; the input box and the status line stay at the bottom.

- **Type** a request and press Enter. Shift+Enter starts a new line. Typing while Fry works queues your message for its next step.
- **Esc** stops the model and any running tools. Work so far is kept.
- **Shift+Tab** changes the permission mode: ask → auto-edit → auto → full → plan. See [permissions-and-safety.md](permissions-and-safety.md).
- **`@path`** attaches a file. **`!command`** runs a shell command yourself; Fry sees its output with your next message.
- **Mouse wheel, PageUp/PageDown** scroll; **Ctrl+Shift+F** searches; dragging selects and copies.
- **Ctrl+C twice** quits. The conversation is printed to your normal terminal on the way out.

Each tool call appears as a card with its live output (and a diff for edits). When Fry needs approval, a panel asks; answer with the keys it shows.

Useful commands inside a session (`/help` lists all):

| Command | What it does |
|---|---|
| `/model` | Pick a model or agent, or add a key |
| `/mode` | Change the permission mode |
| `/undo`, `/rewind` | Put files back as they were before a turn |
| `/new`, `/sessions` | Start fresh / open a recent session |
| `/usage` | Tokens and cost so far |
| `/todos` | Fry's task list for this turn |
| `/remember <text>` | Save a fact for future sessions |
| `/theme`, `/keys` | Change colours / see key bindings |
| `/doctor` | Check that everything works |

## One-shot and scripts

```bash
fry -p "explain src/main.ts"            # print the reply and exit
git diff | fry -p "review this diff"    # stdin is added to the prompt
fry -p --json "…"                       # every event as a JSON line
fry -c                                  # continue the latest session here
fry -r ses_abc123                       # resume a session by id
```

With `-p` nobody can answer an approval, so actions that need one are refused. Use `--mode auto-edit` (edits inside the project and sandboxed commands run), `--mode auto` (a guardian model decides the rest; see below), or allow rules.

## Updating

```bash
fry update check      # is there a newer version?
fry update            # update, after asking
fry update rollback   # go back to the version you had before
```

`fry update` knows how Fry was installed: a release install downloads the new tarball and verifies it; a git checkout is pulled and rebuilt; an npm install is updated with npm. Fry never updates itself without asking, and does not check for updates unless you set `"updates": { "check": true }`.
