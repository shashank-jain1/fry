# Getting started

## Install

One command, on **macOS** (13.5 or later, Apple silicon or Intel) and **Linux** (x64 or arm64). **Windows** 10 and 11 have [their own command](#windows).

```bash
curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh
```

Then open a new terminal and run `fry`. Nothing is needed beforehand, and nothing uses sudo.

What the installer does:

- downloads the latest release and its `SHA256SUMS` from GitHub, and refuses to install if they do not match;
- uses your Node.js if it is 24.11 or newer. Otherwise it downloads the official one from nodejs.org, checks it the same way, and keeps it in Fry's own folder. Your system's Node.js is not touched, and a project that pins an older one does not get in Fry's way;
- unpacks to `~/.local/share/fry/app/<version>` and writes the command `~/.local/bin/fry`;
- if that folder is not on your `PATH`, adds one marked line to your shell's settings (`.zshrc`, `.bashrc`, `.profile` or fish's), and says so.

To remove Fry again, keeping your settings and sessions:

```bash
curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh -s -- --uninstall
```

Settings for the installer go before `sh`, as in `curl … | FRY_VERSION=0.1.0 sh`:

| Variable | Effect |
|---|---|
| `FRY_VERSION=0.1.0` | Install that version instead of the latest |
| `FRY_PREFIX=/opt/fry` | Install under another folder (`$FRY_PREFIX/share/fry/app`, `$FRY_PREFIX/bin/fry`) |
| `FRY_NO_MODIFY_PATH=1` | Leave your shell's settings alone; the installer prints the line to add |
| `FRY_NODE=own` | Use Fry's own Node.js even if yours is new enough |
| `FRY_TARBALL=./fry-0.1.0.tar.gz` | Install from a file you already have; its `SHA256SUMS` is used if it sits next to it |

To update later: `fry update` (see [Updating](#updating)).

### Windows

In PowerShell (no administrator needed):

```powershell
irm https://raw.githubusercontent.com/shashank-jain1/fry/main/install.ps1 | iex
```

It checks its downloads the same way, installs to `%LOCALAPPDATA%\fry`, brings its own Node.js if yours is older than 24.11, and adds `fry` to your `PATH`. The same variables work, set before the command: `$env:FRY_VERSION="0.2.0"; irm … | iex`. To remove Fry again, set `$env:FRY_UNINSTALL=1` first.

Fry runs shell commands with the bash that comes with [Git for Windows](https://git-scm.com/downloads/win). Without it everything else works, and the installer says how to add it: `winget install Git.Git`. The command sandbox and `--exec ssh:<host>` need macOS or Linux; inside [WSL](https://learn.microsoft.com/windows/wsl/install) Fry is the Linux version, and cannot see Windows' apps.

### From source

This needs Node.js 24.11 or newer and pnpm.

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
fry --model agent/claude/haiku  # Claude Haiku, through your Claude sign-in
fry --model ollama/qwen3        # a local model
```

`fry models` lists models from providers that have a key; `fry agents` lists agents.

## The screen

Fry uses the whole terminal. The conversation scrolls above; the input box and the status line stay at the bottom.

- **Type** a request and press Enter. Shift+Enter starts a new line. You can type while Fry works; see below.
- **Esc** stops the model and any running tools. Work so far is kept, and messages it had not read yet come back into the input box.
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
| `/receipt` | What the last work changed, how it was checked, and what was done in apps; `/receipt all` for the session |
| `/try <what>` | Fry starts your app, uses it like a person, and says what works |
| `/project` | The project's test and check commands, and how to correct them |
| `/todos` | Fry's task list for this turn |
| `/remember <text>` | Save a fact for future sessions |
| `/theme`, `/keys` | Change colours / see key bindings |
| `/doctor` | Check that everything works |

### Talking to Fry while it works

| You do | What happens |
|---|---|
| Type and press **Enter** | Fry reads it at its next step, takes it into account and carries on |
| `/next <text>` or **Alt+N** | Fry reads it after the current work |
| `/now <text>` | Fry reads it at once. A running command goes on in the background |
| **↑** in an empty box | The last waiting message comes back for editing |
| `/helpers` | Helpers Fry started: open one, message it, stop it. [More](models-and-agents.md#helpers) |
| `/btw <question>` | An answer on the side. The work goes on and does not see it |
| `/status` | What Fry is doing right now. Asks no model, costs nothing |
| `/pause` | Fry finishes the current step, then waits. `/pause` again, or any message, goes on |

Waiting messages are saved: after a crash, `fry -c` brings them back to the input box. With Claude, a message also arrives in the middle of its work. Other agents get it after their turn, or at once with `/now`, which stops what they do.

### What was checked

When Fry changed code, one line under its reply says what was checked:

```
✓ checked: 14 tests in cart.test.ts, types · 3 files, +41 −12
```

Fry's own record decides what it says, not the model's words. A check counts only if nothing changed after it.

| The line starts with | Meaning |
|---|---|
| `✓ checked` | A check passed after the last change, and none failed |
| `✗ failing` | A check failed after the last change |
| `! changed again after the last check` | It passed, and then code changed |
| `! not checked` | Nothing was run, though the project has tests or checks |
| `not checked: Fry found no tests here` | There was nothing to run |

`⚠ tests changed` is added when the turn removed or skipped a test, or made one expect less. That can be right, so Fry only says it.

`/receipt` lists every file and check, and `fry export --receipt` writes it for a pull request. `/project` shows the commands Fry found for tests, types, lint and build. Correct one with `/project test = make unit`; `none` turns it off and `auto` goes back to what Fry found.

Fry can do more than show it, such as sending unchecked work back to the model: see [`quality`](configuration.md#quality).

### When Fry asks you

Sometimes the answer decides what gets built, and the code cannot tell. Then Fry shows a question with a few choices: press a number, type your own answer, or choose "You decide". An answer is never a permission: a command still asks as it did before.

Fry can also go on with a guess, shown as *assumed: I'll use SQLite*. Say nothing and it stays. `/change Postgres` corrects it, and Fry is told which files it changed since. `/change` alone lists every guess that still stands and what followed from it; `/change 2 Postgres` corrects the second one.

### What Fry learns from your corrections

When you change code that Fry wrote, or refuse an edit, Fry makes a note on your computer. `/taste` turns the notes into one proposed rule, such as *"Use named exports"*. `/taste yes` adds it to `AGENTS.md`, `/taste no` drops it for good. `"taste": false` in the config turns the notes off.

For larger work Fry may show a **plan** first: go, go but ask before edits, no, or say what should be different. In plan mode a "go" lets it start editing. Set `questions` in the [configuration](configuration.md#fields) to `few` or `never` if it asks too much.

## One-shot and scripts

```bash
fry -p "explain src/main.ts"            # print the reply and exit
git diff | fry -p "review this diff"    # stdin is added to the prompt
fry -p --json "…"                       # every event as a JSON line
fry -c                                  # continue the latest session here
fry -r ses_abc123                       # resume a session by id
```

With `-p` nobody can answer an approval, so actions that need one are refused. Use `--mode auto-edit` (edits inside the project and sandboxed commands run), `--mode auto` (a guardian model decides the rest; see below), or allow rules.

## Work through a list at night

Write the tasks as a list, one per line, and say what it may cost:

```bash
fry night tasks.md --budget 5             # leave it open; --hours 6 ends it by time
fry night                                 # in the morning: the report
fry night show 2                          # the receipt, Fry's words and the changes
fry night yes 2                           # bring it into your folder, uncommitted
fry night no 3                            # throw it away
```

Each task works in its own copy of the project, so your folder stays as it is until you say yes. Nobody can answer at night: what Fry would ask about is refused, and the report says so. It needs a git project with at least one commit. `fry night go` continues what was stopped, and fits in work that no longer fits your folder.

## Go on somewhere else

- `/phone` moves the session to your phone. It needs [Telegram](assistant.md#telegram) and `fry gateway` running.
- `/here` brings it back, in the terminal or in the chat. `fry here` does it from any folder.
- In the browser, open the session and press **Take over**.

If Fry was at work, it stops for a moment and goes on in the new place.

## Updating

```bash
fry update check      # is there a newer version?
fry update            # update, after asking
fry update rollback   # go back to the version you had before
```

`fry update` knows how Fry was installed: a release install downloads the new tarball and verifies it; a git checkout is pulled and rebuilt; an npm install is updated with npm. Fry never updates itself without asking, and does not check for updates unless you set `"updates": { "check": true }`.
