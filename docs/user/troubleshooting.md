# Troubleshooting

## Start with `fry doctor`

```bash
fry doctor          # or /doctor in a session
fry doctor --json
```

It checks Node, the install, your config file (syntax and unknown keys), project settings, the session database and its full-text search, keys (by name; values are never printed), the model, agents, git for checkpoints, the sandbox, the Docker or SSH backend if you use one, the gateway, and your terminal. Each problem comes with a fix. It exits with 1 if anything failed.

## Common problems

**The install command seems to freeze.** The installer downloads about 30 MB for Fry and, without a recent Node.js, about 25 to 50 MB more. It shows the progress of both. If *nothing at all* appears, your network does not reach `raw.githubusercontent.com` (some providers block it). Press Ctrl+C and get the same script from the release page (releases after 0.2.0 have it):

```bash
curl -fL --connect-timeout 15 https://github.com/shashank-jain1/fry/releases/latest/download/install.sh | sh
```

**"Fry needs Node.js 24.11 or newer."** Fry uses Node's built-in SQLite. Upgrade Node (nodejs.org, nvm, fnm or your package manager), then run the installer again.

**`fry: command not found` after installing.** The installer links `~/.local/bin/fry`. Add that folder to your `PATH`, for example `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile`, then open a new terminal.

**Fry answers with the demo model.** No model is set up. Pick one with `/model`, set `"model"` in the config, or set a provider key (`fry auth set anthropic`).

**"401" or "invalid API key".** `fry auth list` shows which keys are saved; an environment variable wins over a saved key, so check `env | grep _API_KEY` too.

**An agent backend says it is not signed in.** Run `/agents` and pick it, or `fry agents login <id>`. The agent signs in with its own login.

**Commands fail with "the sandbox could not start".** On Ubuntu 24.04 and later, AppArmor blocks the user namespaces bubblewrap needs. `fry doctor` shows the fix for your system. Until then, set `"sandbox": { "enabled": false }` to run commands unsandboxed (they are then asked about in auto-edit), or use `--exec docker`.

**A command needs the network and is refused in the sandbox.** Add the host to `sandbox.allowDomains`, or approve the command when Fry asks to run it outside the sandbox.

**Auto mode asks about everything.** The guardian needs an API model. Set `roles.guardian` or `smallModel` to one (for example `haiku`). With an agent backend as the only model, auto behaves like ask.

**Colours look wrong.** Try `/theme` and pick `fry-light` on a light background or `contrast`. `NO_COLOR=1` turns colour off. In tmux, set `default-terminal` to `tmux-256color`.

**Keys do nothing.** `/keys` shows the current bindings; a typo in `keybindings.json` is reported when Fry starts.

**`--exec docker` fails.** `fry doctor` checks that Docker runs. On Docker Desktop only your home folder is shared by default, so a project elsewhere cannot be mounted.

**`--exec ssh:host` fails with "Host key verification failed".** Connect once yourself with `ssh host` to accept the host key; Fry never adds host keys.

**The Telegram bot does not answer.** Is `fry gateway` running (`fry gateway status`)? A new user must be approved: `fry gateway pending`, then `fry gateway pair <code>`.

**Hey Fry does not hear its name.** `fry doctor` says what is missing. Its name is only heard with speech to text on this computer: `fry hey setup` shows the commands. On a Mac, allow the microphone for Hey Fry (or your terminal) in System Settings, Privacy & Security. Meanwhile the hotkey, or `fry hey talk`, makes it listen.

**Hey Fry shows no light on Linux.** The light and the orb are part of the GNOME overlay. Run `fry live --install-overlay` (again, if an earlier Fry installed it), then log out and in. Other desktops have neither.

**Windows: "There is no shell here".** Fry runs commands in the bash of Git for Windows: `winget install Git.Git`, then start Fry again.

## Undoing changes

`/undo` reverts the last turn's file changes; `/rewind` picks an earlier point. Both work from Fry's own snapshots, not your git history.

## Where things are

| What | Where |
|---|---|
| Settings, keys, memory | `~/.config/fry/` |
| Session logs | `~/.local/share/fry/fry.db` (`fry sessions`, `fry replay <id>`, `fry export <id>`) |
| Snapshots | `~/.local/share/fry/checkpoints/` |
| The installed app | `~/.local/share/fry/app/<version>` |
| Gateway status | `fry gateway status` |

`FRY_HOME` moves all of it to one folder. To report a bug, include `fry doctor --json` and, if you can, `fry export <session> --format json` (check it for anything private first).

## Uninstalling

```bash
rm ~/.local/bin/fry
rm -rf ~/.local/share/fry/app
```

Add `~/.config/fry` and the rest of `~/.local/share/fry` to remove your settings, keys and history too.
