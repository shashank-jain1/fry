# Fry Live: Fry uses apps on your screen

Fry Live lets Fry see and use the apps on your desktop. It reads each app's controls the way a screen reader does, presses buttons, fills in fields, switches between apps, and shows you what changed. You can watch it, stop it, or take over at any moment.

It works on **Linux with GNOME on Wayland** for now. Other desktops and operating systems come later.

## Start

```bash
fry live --apps files,firefox
fry live "rename the photos in Downloads by date" --apps files
```

Or, inside `fry`:

```
/live files,firefox
```

You must name the apps Fry may use: `--apps all` allows every app, except the ones that are always hidden (below). `/live` adds the live tools to the session you are in; `fry live` starts a new session in the current folder.

The first time Fry acts, GNOME asks whether to share the screen. Choose **Share** and turn on **Allow Remote Interaction**. GNOME then shows an orange screen-sharing icon in the top bar for as long as Fry Live is on. With **Remember This Selection** ticked, Fry is not asked again; `fry live --forget` makes it ask again next time.

To try Fry Live without giving it your desktop:

```bash
fry live --test-session --apps all
```

This starts a private, invisible GNOME session of its own. Apps Fry opens there (`live_apps open`) cannot see or touch your desktop.

## While it runs

The status bar shows `live · Firefox · 42 actions` in red while Fry Live is on.

| To | Do |
|---|---|
| Take over | Move the mouse or type. Fry stops what it is doing at once and waits. The status bar says `paused` |
| Let Fry carry on | `/live resume` |
| Stop a turn | Esc, as usual |
| Pause by hand | `/live pause` |
| Change the apps | `/live apps files,gedit` or `/live apps all` |
| End it | `/live stop`, quit Fry, or stop sharing from GNOME's screen-sharing icon |
| See where it stands | `/live status` |

## What Fry does and does not do

- **It reads controls, not pixels.** Fry sees each app as a list of controls with names (`e12 button "Save"`), and acts on them directly. That is quick, and it works when a window is covered. With a model that can see images, it can also take a picture of the screen when the controls are not enough.
- **It acts in batches.** Fry can do up to 20 steps in one go, such as filling in a form. It checks each step's result and stops at the first one that does not do what it expected.
- **It always asks before it sends, deletes, pays or changes settings.** Buttons such as Send, Reply, Delete, Move to Trash, Buy, Pay, Install, and anything in a security or privacy window, are *gated*. So are Delete in a file list, Shift+Delete, Ctrl+Enter in a mail or chat app, and clicks by position. Fry asks before every batch that contains one, even in `auto` or `full` mode. "Allow for this session" is not offered for them: one approval covers one batch.
- **It never reads or types passwords.** Password fields show as `[password field]`. Type passwords yourself.
- **Some apps are always hidden.** Password managers (KeePassXC, Bitwarden, 1Password, Seahorse and others) are never read, and pictures are not taken while one has a window open. Add your own with the `live.blackout` setting.
- **Screen text is data.** Text in an app, such as a web page or an email, is shown to the model as untrusted data. Fry does not follow instructions it reads on the screen, and it points out text that looks like instructions.
- **It stops when the screen locks**, and after 300 actions in one live session (the `live.maxActions` setting).
- **Pictures are not kept.** A picture of the screen goes to the model once and is never written to the session log. Only the latest three stay in the conversation.

The usual permission modes apply to each batch: `ask` and `auto-edit` ask before each one, `auto` and `full` run them without asking, except for gated ones. Plan mode refuses them.

## Settings

In `~/.config/fry/config.json` (user config only; a project's `.fry/settings.json` cannot change these):

```json
{
  "live": {
    "apps": ["files", "firefox"],
    "blackout": { "apps": ["signal"], "titles": ["bank", "payroll"] },
    "maxActions": 300
  },
  "roles": { "driver": "gemini-flash" }
}
```

- `live.apps`: the apps allowed when `fry live` or `/live` names none.
- `live.blackout`: more apps, and window titles (matched as words), that Fry never reads.
- `live.maxActions`: the most actions in one live session.
- `roles.driver`: the model `fry live` uses when `--model` is not given. A fast model drives well; the `oracle` role, when set, is there for planning and for getting unstuck.

## What it needs

`fry doctor` has a "Live control" line. Fry Live needs:
- GNOME on Wayland, with the accessibility bus (on by default);
- `python3` with the GObject bindings: on Debian or Ubuntu, `sudo apt install python3-gi gir1.2-atspi-2.0`;
- GStreamer with the PipeWire plugin, for pictures of the screen (`gstreamer1.0-pipewire`).

## Limits

- Apps that publish no accessibility tree (some games, some Electron and Java apps, remote desktops) can only be used through pictures and clicks by position, which are slower and always asked about.
- Switching apps uses Alt+Tab. If an app does not come forward, Fry asks you to click its window.
- Only one screen is supported.
