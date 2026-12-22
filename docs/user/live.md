# Fry Live: Fry uses apps on your screen

Fry Live lets Fry see and use the apps on your desktop. It reads each app's controls the way a screen reader does, presses buttons, fills in fields, switches between apps, and shows you what changed. You can watch it, talk to it, stop it, or take over at any moment.

It works on **macOS 14 or later** and on **Linux with GNOME on Wayland**. Where the two differ, this page says so.

## Start

```bash
fry live --apps files,firefox
fry live "rename the photos in Downloads by date" --apps files
fry live --apps firefox --voice
```

Or, inside `fry` (or the GUI, `fry gui`):

```
/live files,firefox
```

**Which model.** Fry Live runs on any of Fry's own models (with an API key), or on **Claude Code** (`agent/claude/…`, your own Claude login, no key needed). With Claude Code, Fry hands it the live tools through a small server on `127.0.0.1`, protected by a random token kept in a private file, that lives only as long as the session; every call still goes through Fry's approvals and gates, on the tool card claude already shows. Turning live control on or off restarts `claude` on the same conversation, so the tools appear or go. Other agents (OpenCode, Copilot, Hermes) cannot take Fry's tools yet, and `/live` says so.

With Claude Code, auto mode has no guardian to ask (the guardian needs one of Fry's own models), so every batch is asked about. Use `/mode full` to let batches run, while gates (send, delete, pay, settings) still ask.

You must name the apps Fry may use: `--apps all` allows every app, except the ones that are always hidden (below). `/live` adds the live tools to the session you are in; `fry live` starts a new session in the current folder.

### On a Mac: allow it once

macOS asks before any program may use other apps. The first `fry live` opens that request and stops. In **System Settings › Privacy & Security › Accessibility**, turn on the app Fry runs in (Terminal, iTerm, VS Code), then start it again.

- macOS gives the permission to the terminal, so everything you run in that terminal gets it. A separate terminal app for Fry keeps the two apart.
- **Screen & System Audio Recording** is needed only for pictures of the screen, and **Microphone** only for voice. Fry works without either.
- To take the permission back, turn the same switch off.

The marks, the menu bar item and the hotkeys (below) are built in. In a git checkout the driver is compiled the first time, which needs Apple's command line tools (`xcode-select --install`); a release has it ready.

Examples on this page use Linux app names; on a Mac it is `--apps safari,notes`.

### On Linux: the screen-sharing dialog

The first time Fry acts, GNOME asks whether to share the screen. Choose **Share** and turn on **Allow Remote Interaction**. GNOME then shows an orange screen-sharing icon in the top bar for as long as Fry Live is on. With **Remember This Selection** ticked, Fry is not asked again; `fry live --forget` makes it ask again next time.

To try Fry Live without giving it your desktop (Linux only):

```bash
fry live --test-session --apps all
```

This starts a private, invisible GNOME session of its own. Apps Fry opens there (`live_apps open`) cannot see or touch your desktop.

## While it runs

The status bar shows `live · Firefox · 42 actions` while Fry Live is on.

| To | Do |
|---|---|
| Take over | Move the mouse or type while Fry works. It stops what it is doing at once and waits. The status bar says `paused`. Answering an approval, or typing the next request, does not count |
| Let Fry carry on | `/live resume` |
| Stop a turn | Esc, as usual |
| Pause by hand | `/live pause`, Super+Alt+P with the overlay, or Control+Option+Command+P on a Mac |
| Change the apps | `/live apps files,gedit` or `/live apps all` |
| End it | `/live stop`, Super+Alt+Escape with the overlay, Control+Option+Command+Escape on a Mac, quit Fry, or stop sharing from GNOME's screen-sharing icon |
| See where it stands | `/live status` |

## The overlay: see each step before it happens

On a Mac this is part of Fry: the state is in the menu bar (`Fry ● · Safari`), steps show for 80 ms, the hotkeys use Control+Option+Command, and hidden apps are left out of pictures altogether.

On GNOME it is a small extension. Install it once:

```bash
fry live --install-overlay
```

Then log out and back in (GNOME on Wayland only finds new extensions at login) and turn it on with `gnome-extensions enable fry-live@fry.dev`. It draws nothing until Fry Live runs. `fry live --remove-overlay` takes it away again.

With the overlay:
- **Before each step**, an orange outline marks the window and a box marks the control Fry is about to use, with the step in words (`click "Send"`). It shows for 150 ms before the step happens (`live.previewMs`; 0 turns the wait off).
- **A bar in the top panel** shows `Fry · live · Firefox · 12`. Its menu lists the next steps and has Pause, Stop and Talk, and the cost so far.
- **Approvals appear on the screen too**, as a box with **Allow once** and **Deny**. Answer there or in the terminal; the first answer counts.
- **Hotkeys**: Super+Alt+P pauses and resumes, Super+Alt+Escape stops, Super+Alt+Space is Talk (voice, below).
- **Switching apps** brings the exact window forward, instead of using Alt+Tab.
- **Pictures of the screen** paint hidden windows (password managers, `live.blackout`) black, so a look with pixels works while one is open. Without the overlay, Fry refuses to take a picture then.

The marks never appear in the pictures Fry takes: they are hidden for that moment.

## Voice

This is voice during live control. For an assistant that is always there and wakes when you say its name, see [Hey Fry](hey-fry.md).

Talk to Fry while it works: `fry live --apps firefox --voice`, or `/voice on` once live control is on.

```
/voice on | off | talk | status | wake | open
```

- **Wake word** (the default): start with "Fry": *"Fry, fill in the form with my work address."* Saying "Fry" alone means the next thing you say is for Fry. `live.voice.wakeWord` changes the word.
- **Talk**: `/voice talk` or Super+Alt+Space, then speak. `/voice open` takes everything said, which suits a quiet room.
- **Interrupting.** As soon as you start speaking while Fry works, its next step waits. If what you said was for Fry, the turn stops and your words go to the model, so *"Fry, no, the city is Porto"* corrects it mid-way. If it was not, Fry carries on.
- **Approvals**: while Fry asks, a bare "yes", "allow" or "go ahead" allows once; "no", "stop" or "deny" denies. Anything else denies and goes to the model as your reason, as typing does.
- **Commands**: "Fry, pause", "Fry, carry on", "Fry, stop" act on live control at once, without the model.
- **Spoken replies** are off by default. With `live.voice.speak: true`, Fry reads the end of each reply aloud with the system's voice (`say` on a Mac, Windows' own on Windows, `spd-say` on Linux), and stops listening while it speaks.

What was heard shows in the terminal with a 🎙. Audio stays in memory: it goes to speech to text once and is never written to disk or the session log.

**Speech to text** is needed. In order of preference:
- a local program such as whisper.cpp (nothing leaves the computer):
  `"stt": { "command": ["whisper-cli", "-m", "/path/to/ggml-base.en.bin", "-nt", "-f", "{file}"] }`;
- a local or self-hosted server with an OpenAI-compatible `/audio/transcriptions`:
  `"stt": { "baseUrl": "http://localhost:8080/v1", "model": "whisper-1" }`;
- OpenAI (`gpt-4o-mini-transcribe`) or Groq (`whisper-large-v3-turbo`) with a key saved by `fry auth set openai` or `fry auth set groq`. These cost a little per minute of speech.

`fry doctor` says which one `/voice on` would use.

## From your phone

With the chat gateway running (`fry gateway`), the owner can start live control on the computer from their private chat with the bot:

```
/live firefox
/live stop
```

Approvals arrive as cards with buttons. Gated steps only ever offer **Allow once**. Nobody else, and no group chat, can start it. The screen-sharing dialog needs someone at the computer the first time; after that GNOME remembers the choice.

## In workflows

A prompt step may use live control:

```yaml
steps:
  - id: fill
    prompt: Fill in the expense form in Firefox from receipts.csv.
    live: { apps: [firefox] }
```

The run asks before the step starts, every time: a workflow file cannot give itself your screen. The step's session gets the live tools for those apps only, and live control stops when the step ends. Live steps run from Fry's terminal (`/workflow`) and the GUI.

## What Fry does and does not do

- **It reads controls, not pixels.** Fry sees each app as a list of controls with names (`e12 button "Save"`), and acts on them directly. That is quick, and it works when a window is covered. With a model that can see images, it can also take a picture of the screen when the controls are not enough. For apps with no controls, a picture with a coordinate grid (`live_look` with `grid`) lets it click by position; such clicks are always asked about.
- **It acts in batches.** Fry can do up to 20 steps in one go, such as filling in a form. It checks each step's result and stops at the first one that does not do what it expected.
- **It always asks before it sends, deletes, pays or changes settings.** Buttons such as Send, Reply, Delete, Move to Trash, Buy, Pay, Install, and anything in a security or privacy window, are *gated*. So are Delete in a file list, Shift+Delete, Command+Delete on a Mac, Ctrl+Enter in a mail or chat app, and clicks by position. Fry asks before every batch that contains one, even in `auto` or `full` mode. "Allow for this session" is not offered for them: one approval covers one batch.
- **It never reads or types passwords.** Password fields show as `[password field]`. Type passwords yourself.
- **Some apps are always hidden.** Password managers (Apple's Passwords and Keychain Access, KeePassXC, Bitwarden, 1Password, Seahorse and others) are never read, and they are painted black or no picture is taken while one has a window open. Add your own with the `live.blackout` setting.
- **Screen text is data.** Text in an app, such as a web page or an email, is shown to the model as untrusted data. Fry does not follow instructions it reads on the screen, and it points out text that looks like instructions.
- **It stops when the screen locks**, and after 300 actions in one live session (the `live.maxActions` setting).
- **Pictures are not kept.** A picture of the screen goes to the model once and is never written to the session log. Only the latest three stay in the conversation.
- **Where taking over cannot be noticed** (a desktop that does not report input), Fry says so and asks before every batch.

The usual permission modes apply to each batch: `ask` and `auto-edit` ask before each one, `auto` and `full` run them without asking, except for gated ones. Plan mode refuses them.

## How it went: `fry live stats`

```bash
fry live stats            # the last 200 sessions
fry live stats 3f2a9c1b   # one session
```

It reads the session log and shows batches, actions per batch, actions a minute while acting, the share of actions on controls against clicks by position, the time from your message to the first batch, failed batches and unmet expectations, takeovers, interruptions, and how many batches asked first.

## Settings

In `~/.config/fry/config.json` (user config only; a project's `.fry/settings.json` cannot change these):

```json
{
  "live": {
    "apps": ["files", "firefox"],
    "blackout": { "apps": ["signal"], "titles": ["bank", "payroll"] },
    "maxActions": 300,
    "previewMs": 150,
    "voice": {
      "mode": "wake",
      "wakeWord": "fry",
      "speak": false,
      "endSilenceMs": 600,
      "stt": { "command": ["whisper-cli", "-m", "/path/to/ggml-base.en.bin", "-nt", "-f", "{file}"] }
    }
  },
  "roles": { "driver": "gemini-flash" }
}
```

- `live.apps`: the apps allowed when `fry live` or `/live` names none.
- `live.blackout`: more apps, and window titles (matched as words), that Fry never reads.
- `live.maxActions`: the most actions in one live session.
- `live.previewMs`: how long the overlay shows a step before it happens.
- `live.voice.mode`: `wake`, `talk` or `open`. `wakeWord`, `speak` and `endSilenceMs` (the silence that ends what you say) as above.
- `live.voice.stt`: `command`, or `baseUrl` and `model`, or `provider` (`openai` or `groq`) and optionally `model` and `language`.
- `roles.driver`: the model `fry live` uses when `--model` is not given. A fast model drives well; the `oracle` role, when set, is there for planning and for getting unstuck.

## What it needs

`fry doctor` has "Live control", "Live overlay" and "Live voice" lines. On a Mac it needs macOS 14 or later and the permission above. On Windows 10 or 11 it needs nothing more: the first start compiles its driver with the compiler Windows has, which takes a few seconds. On Linux it needs:
- GNOME on Wayland, with the accessibility bus (on by default);
- `python3` with the GObject bindings: on Debian or Ubuntu, `sudo apt install python3-gi gir1.2-atspi-2.0`;
- GStreamer with the PipeWire plugin, for pictures of the screen (`gstreamer1.0-pipewire`);
- for voice, GStreamer's `webrtcdsp` (in `gstreamer1.0-plugins-bad`) and a microphone; for spoken replies, `speech-dispatcher`.

## Limits

- Apps that publish no accessibility tree (some games, some Electron and Java apps, remote desktops) can only be used through pictures and clicks by position, which are slower and always asked about.
- On GNOME without the overlay, switching apps uses Alt+Tab. If an app does not come forward, Fry asks you to click its window.
- On Linux only one screen is supported. On a Mac or Windows, a picture shows the screen the app is on. One session at a time has live control.
- On a Mac, Fry sees windows on the current Space only.
- KDE and other desktops may work through the same desktop portal, untested.
- On Windows, an app that runs as administrator cannot be driven.
