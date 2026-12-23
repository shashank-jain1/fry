# The GUI: Fry in a window, a browser, your phone and VS Code

Everything you can do in the terminal, you can do in the GUI, on the same sessions. A session started in the terminal can be continued in a window and the other way round, because both read and write the same session log.

There are four ways in:

| Way | Command | Good for |
|---|---|---|
| A desktop window | `fry gui [folder]` | Working in a window of its own |
| A browser tab | `fry serve` | Any browser, or another computer through a tunnel |
| Your terminal session, from a browser or phone | `/remote` inside `fry` | Following or answering a session you started in the terminal |
| VS Code | the Fry extension | Working beside your editor |

## A desktop window: `fry gui`

```bash
fry gui            # opens the session list
fry gui ~/project  # opens a new session in that folder
```

`fry gui` starts the server in the background if it is not running already, then opens a window.
- If Chrome, Chromium, Brave or Edge is installed, the window is an app window with no browser bar. `FRY_BROWSER=/path/to/browser` picks another browser.
- Otherwise the link opens in your default browser.
- The browser can install Fry as an app (its address bar has an install button), which gives it a launcher entry and an icon.

Closing the window does not stop the server, so the next `fry gui` opens at once. `fry serve stop` stops it.

`--model`, `--port` and `--host` are passed on to the server it starts.

## A browser tab: `fry serve`

```bash
fry serve                # a free port on 127.0.0.1
fry serve --port 4800
fry serve stop
```

It prints a link with a sign-in key after `#k=`. Opening the link signs that browser in; the key is then removed from the address bar and kept in a cookie for that browser only. **Keep the link private**: anyone who has it can drive Fry, and Fry can run commands on your computer.

The server listens on 127.0.0.1 only, so only programs on your computer can reach it. To use it from somewhere else:

- **Best: an SSH tunnel.** On the other computer, `ssh -L 4800:127.0.0.1:4800 you@your-computer`, then open the link with `127.0.0.1:4800`.
- **Or Tailscale**, or a similar private network, with `--host <your tailscale address>`.
- `--host 0.0.0.0` listens on every network. Fry warns you, because the connection is not encrypted. Use it only on a network you trust.

The server's details (its port and the key) are in `serve.json` in Fry's data folder (`~/.local/share/fry` unless `FRY_HOME` is set), readable only by you.

## What the window shows

- **Left: sessions.** Recent sessions grouped by folder. **New session** asks for a folder. The board and the workflows are at the bottom.
- **Middle: the conversation.** Replies stream with Markdown, tables and code blocks with a copy button. Tool calls are cards: commands with their output, edits as diffs. Click a card to open or close it.
- **Right: the side panel.** The todo list, helpers (with buttons to message, stop or bring in their work), a running workflow and facts about the session. The button at the top right of the conversation shows or hides it.
- **Bottom: the status bar.** Mode, model, effort, how full the context is, cache use, cost and the sandbox. Click the mode or the model to change them.

On a narrow window or a phone, the session list and the side panel become drawers: the menu button at the top left opens the list, and the button at the top right opens the side panel. Tapping the conversation closes them.

### Typing

- **Enter** sends; **Shift+Enter** starts a new line.
- **`/`** shows the commands, as in the terminal. Every terminal command works here: `/model`, `/mode`, `/usage`, `/rewind`, `/memory`, `/workflow <name>`, `/delegate`, `/review` and the rest, plus your own commands and skills.
- **`!command`** runs a shell command yourself, and **`@path`** attaches a file.
- **↑ and ↓** go through what you sent before.
- **Esc** stops Fry. Work so far is kept, and messages it had not read come back into the box.
- A message you send while Fry works waits above the box until its next step. **Edit** takes it back, **Send now** makes Fry read it at once. `/next`, `/btw`, `/status` and `/pause` work [as in the terminal](getting-started.md#talking-to-fry-while-it-works).
- Fry's questions and plans show as a card with buttons and a box for your own answer. Something it assumed shows with a button for each other choice.

### Keys

| Key | Does |
|---|---|
| Ctrl+K | The command palette: every command, session and view |
| Ctrl+/ | Focus the message box |
| Ctrl+T | Show or hide thinking |
| Esc | Stop Fry, or close the open menu or drawer |
| y / a / n / f | Answer an approval: allow, allow for this session, deny, deny and say why |

### Approvals

When Fry asks before a tool runs, a card shows what it wants to do (the command, or the edit as a diff) with **Allow**, **Allow for this session** (the rule it adds is shown), **Deny** and **Deny and say why**. The keys y, a, n and f answer it. **Change it** (e) lets you edit a command before it runs. The card also says whether `/undo` can bring the change back. If the window is in the background, the browser shows a notification. It asks to allow notifications the first time you click in the window.

### Themes

**Theme** at the bottom of the session list, or `/theme`, picks one: match the system (the default), Fry (dark), Fry light, high contrast or plain. Each is shown as you move through the list. The choice is kept per browser.

## A session open in two places

Only one Fry may write to a session at a time.

- If a session is open in a terminal, the GUI opens it **read-only**: a banner says which Fry has it, and new messages appear as the terminal writes them. When the terminal lets go (you quit, or switch session), the banner offers **Take over**.
- The terminal refuses to open a session the GUI has open, and says which process holds it.
- The GUI lets go of a session when you leave it, unless Fry is still working in it.

## The task board and workflows

- **Board** (bottom left, or Ctrl+K "Board") shows the tasks of `/delegate` and manager runs in columns: planned, working, checking, passed, merged and failed. Click a task to open its run.
- **Workflows** lists the workflows for the open folder and your own. Open one to read its steps, fill in its inputs and run it. The run viewer shows each step as it goes, with Stop and Resume. A step that waits for your approval shows its card in the session.
- **Editing.** **Edit** opens a workflow in the editor (a built-in workflow is copied first). It checks the YAML as you type, lists problems with their line numbers, and draws the steps as a graph. **Save** writes it to the project's `.fry/workflows` or to your own.

## Your terminal session from a browser or phone: `/remote`

Inside `fry`, type `/remote`. Fry prints a link and the terminal's status line shows how many browsers are watching. Open the link in a browser on the same computer, and the browser and terminal drive the **same** session: a message typed in either shows in both, and an approval can be answered in either (the first answer counts).

To reach it from your phone, listen on your network and scan the QR code the terminal draws:

```
/remote --host 0.0.0.0
```

The warning about `fry serve --host` applies here too: use it only on a network you trust. `/remote off` stops it, and so does quitting Fry.

A workflow started in the terminal runs in the terminal; the browser sees its messages but not its run viewer.

## VS Code

The Fry extension adds a Fry view to VS Code's side bar. It runs `fry acp` in the workspace folder, the way Zed and JetBrains do, so it needs the `fry` command but not `fry serve`.

**Install.** The extension is not on the Marketplace yet. Build it from a checkout and install the file:

```bash
node scripts/package-vscode.mjs
code --install-extension dist-release/fry-vscode-0.5.0.vsix
```

**Using it.** Click Fry in the activity bar.
- Replies stream with Markdown, tool calls are cards with their output, and edits show as diffs.
- The plan shows at the top.
- The menu in the view's header changes the permission mode. **New** starts a new session.
- When Fry asks before a tool runs, the card shows the choices. If the view is hidden, a VS Code notification asks instead.
- Enter sends, Shift+Enter starts a new line, and Esc stops Fry.

**Settings.**

| Setting | Default | What it does |
|---|---|---|
| `fry.path` | `fry` | The program to run |
| `fry.model` | Fry's default | The model for new sessions, e.g. `sonnet` or `agent/claude` |
| `fry.mode` | the folder's setting | The permission mode: `ask`, `auto-edit`, `auto`, `full` or `plan` |

After changing a setting, run **Fry: Restart the Agent** from the command palette.

**What it does not do yet.** It reads and writes files on disk, like Fry in the terminal, so edits that are not saved in VS Code are not seen. It shows the session it started, not past ones: use `fry -c` or the GUI for those. Slash commands are those Fry offers over ACP.

## When something goes wrong

| Problem | Fix |
|---|---|
| "Open the link `fry serve` printed" | The browser has no key. Open the full link, including `#k=…`. `fry serve stop` and `fry serve` give a new one |
| The page does not load from another computer | The server listens on 127.0.0.1. Use an SSH tunnel, or `--host` |
| "Open in another Fry (pid N)" | A terminal has the session. Quit it there, then click **Take over** |
| `fry gui` opens a normal browser tab | No Chromium-based browser was found. Set `FRY_BROWSER` |
| The VS Code view says it could not start Fry | Check that `fry` runs in a terminal, or set `fry.path` to its full path |
| A port is in use | Leave `--port` out to get a free one |
