# Fry user guide

Fry is a coding agent and personal assistant for the terminal, with a GUI for a window, a browser or VS Code. It reads and edits your code, runs commands, and asks before anything risky. It works with about 40 model providers, local Ollama models, or coding agents you already have (Claude Code, opencode, Copilot and anything that speaks ACP). It remembers what you tell it, can be reached from Telegram, and runs jobs on a schedule.

## Install

On macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh
```

On Windows, in PowerShell: `irm https://raw.githubusercontent.com/shashank-jain1/fry/main/install.ps1 | iex`

The installer does not use sudo. It puts Fry in `~/.local/share/fry` and the `fry` command in `~/.local/bin`, after checking the download against its published checksum. If you prefer to build from source, see [getting-started.md](getting-started.md#from-source).

## First session

```bash
cd your-project
fry
```

The first time, Fry shows what it found on your machine: coding agents that are already installed and signed in, providers that already have a key, a local Ollama. Pick one, or add an API key, or try the offline demo. Then type what you want done.

## Where to go next

| Page | Read it to |
|---|---|
| [Getting started](getting-started.md) | Install, pick a model, learn the screen, work through a list at night, go on with your phone |
| [Permissions and safety](permissions-and-safety.md) | Understand what Fry may do without asking, and how to change that |
| [Models and agents](models-and-agents.md) | Use other providers, roles, fallbacks, agent backends and manager mode |
| [The GUI](gui.md) | Use Fry in a window, a browser, from your phone, or in VS Code |
| [Fry Live](live.md) | Let Fry use apps on your screen while you watch, and take over at any time |
| [Hey Fry](hey-fry.md) | Talk to your computer: the voice assistant, its icons and its hotkey |
| [Personal assistant](assistant.md) | Memory, search, Telegram, scheduled jobs, webhooks, profiles |
| [Extending Fry](extending.md) | Skills, commands, agents, hooks, MCP, workflows, themes, keys, status line |
| [Configuration](configuration.md) | Every setting, with its default |
| [Evals](evals.md) | Measure Fry against other agents, replay sessions, Terminal-Bench |
| [Our numbers](numbers.md) | What we measured, with what failed |
| [Troubleshooting](troubleshooting.md) | `fry doctor`, common problems, where files live |
