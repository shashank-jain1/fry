# Phase 8 — Live computer control ("Fry Live")

**Status:** stages A and B built and tested, 17 Dec 2026 (§17), after a spike on this machine (§4). Researched 15 Dec 2026, one day after OpenAI launched the feature this phase answers. Stages C–E stay as plans (§14). Not yet tried by hand on a real desktop with a real model (§13, last part).

**Goal:** you talk or type to Fry while it operates your whole desktop in front of you — clicking, typing and moving between apps — and you can interrupt, correct or take over at any moment.

**Depends on:** Phase 1 (tools, permissions) and Phase 2 (sandbox, budgets, untrusted-data handling). Stage E also needs the Phase 4 routing file and the Phase 5 voice work. Stages A–C can start as soon as Phase 2 is done, in parallel with other phases.

---

## 1. What ChatGPT Skydive is

OpenAI launched Skydive on 14 December 2026 in the ChatGPT desktop app for macOS. All figures below are OpenAI's own claims from launch-day coverage; none are independently measured.

| Area | What is known |
|---|---|
| **Interaction** | Started from an icon or Control+Space. Voice or typed input, switchable mid-session. No push-to-talk: the model decides whether you are talking to it. You can interrupt and redirect while it works, and it can start acting before you finish speaking |
| **Perception** | A continuous live video feed of the entire desktop, in place of the older screenshot loop. Microphone audio is streamed as audio tokens. OpenAI says the stream gives the model a sense of time passing |
| **Model** | One model (GPT-6.1 Terra) takes video and audio and emits actions; there is no model choice. It is a new inference mode on a rebuilt serving stack, not a new model |
| **Speed** | "Action response time" 17× faster on the Default tier and 26× on Fastest than the same model in the old computer-use mode. About 2 minutes per benchmark task against 11, with accuracy said to be the same. One tester reported over 300 clicks a minute |
| **Feedback on screen** | Highlights, annotations, text overlays and circles drawn over apps to show where it is acting |
| **Taking over** | Moving the mouse pauses it and user input has priority. A stop button, a shortcut, or Esc twice stops it, reportedly within one second |
| **Safety** | Pauses for review before sending messages or permanently deleting files. Fast probes check each action before it runs and escalate to a slower monitor. No raw video or audio is retained; flagged sessions keep a transcript, a text summary of the screen and an action log for 30 days |
| **Limits** | macOS only; Pro and Business Premium plans; not in the EEA, UK or Switzerland. Usage is metered in hours per week, and the fastest tier uses the allowance about nine times faster. No developer API |

**Not disclosed:** frame rate and resolution; whether it reads the accessibility tree or only pixels; how actions are encoded; absolute latency in milliseconds; how password and payment fields are handled.

**What testers said:** the fluid voice control and speed impressed them. The criticisms were "silly mistakes" (opening the wrong app through Spotlight), that speed makes a wrong click costly, unease about streaming the whole screen with no way to black out windows, quota drain, and that a shell script is still better for routine scripted jobs.

## 2. What Fry can and cannot copy

- **Cannot copy:** the engine. Skydive's speed comes from a proprietary serving mode that streams video into one model, and it has no API. No model available to Fry today is known to do the same thing end to end.
- **Can copy:** the whole experience around it — live voice, barge-in, on-screen overlay, instant takeover, review gates.
- **Can do better:**
  - **Any model.** Skydive is locked to one. Fry Live works with whichever model you choose, and routes fast and slow work to different ones.
  - **Linux and Windows,** not only macOS. Development starts on this machine: Ubuntu 26.10, GNOME on Wayland.
  - **Private by design.** Chosen apps only instead of the whole desktop, and blackout rules that hide sensitive windows before anything leaves the machine. Skydive has neither.
  - **Not only clicking.** Fry already has a shell, file tools, MCP and workflows. When a command does the job faster than the mouse, Fry uses the command.
  - **Auditable.** Every action is written to the session log and can be replayed.

The honest expectation: Fry Live will feel live and be controllable in the same way, but its raw action speed depends on the model behind it. Section 5 covers how we close as much of that gap as software can.

## 3. The experience

1. `fry live`, the `/live` command, or a global hotkey starts a session. Fry asks which apps or screens it may see and control; the operating system shows its own consent dialog.
2. A small always-on-top bar shows the state: listening, thinking, acting, paused, waiting for approval.
3. You speak or type: "open the sales sheet and make a chart of Q3 by region". Fry starts acting while narrating briefly in the bar.
4. An overlay marks where Fry is about to click and what it is typing into. Nothing happens off-screen that the overlay does not show.
5. You say "no, the other tab" — Fry stops the current action and re-plans. This is barge-in: speech or typing interrupts immediately.
6. You move the mouse or press a key — Fry pauses at once and hands control back. "Go on" resumes.
7. Esc twice, the hotkey, or the stop button ends the session within a second.
8. Before anything irreversible (send, delete, pay, post), Fry stops and shows exactly what it is about to do.

## 4. What the spike showed

Before designing, the pieces were tried on this machine (Ubuntu 26.10, GNOME Shell 51 on Wayland). All of it ran in a **private headless GNOME session**: its own D-Bus bus, home folder and runtime folder, started with `gnome-shell --headless --virtual-monitor`. Nothing touched the desktop in use.

| Tried | Result |
|---|---|
| Reading the UI tree through AT-SPI (Python, `gi.repository.Atspi`) | Works for GTK 3, GTK 4 and libadwaita (zenity). Every control has role, name, states, actions and bounds. A whole app reads in 3–5 ms |
| Filling a form with accessibility actions alone: `EditableText.set_text_contents`, `Action.do_action("click")`, `do_action("toggle")` | Works in all three toolkits. Text set, box checked, button pressed and the app reacted, with no mouse or keyboard events |
| Keyboard and pointer through Mutter's remote-desktop D-Bus API | Works. Keys go to whatever has focus |
| A frame through Mutter's screen cast, PipeWire and GStreamer | A PNG of the screen in about 60 ms per one-shot pipeline |
| GNOME's screen-sharing indicator | Shown in the top bar while a cast runs |

**Lessons that shape the design.**
- **Semantic actions first.** Most controls can be pressed, toggled and filled through the accessibility API. That needs no pointer, no coordinates and no screenshot, and it cannot miss by a few pixels. Mouse and keyboard events are the fallback.
- **Positions are window-relative on Wayland.** An app does not know where its window is on screen, so tree bounds cannot be turned into screen clicks. Pointer clicks use coordinates in a captured frame instead (§7.3).
- **Focus is not raised by the tree.** `grab_focus` moves focus inside a window but does not bring the window forward. In the spike, a typed key went to the GNOME overview, not the form. Opening and switching apps is its own action (§7.2).
- **Labels carry noise.** GTK labels expose eight clipboard actions each. The formatter hides them.
- **Tools on hand.** Python 3 with GObject introspection (AT-SPI, Gio, GStreamer) is installed on every GNOME desktop. There is no Rust toolchain, no Xvfb and no X11 or libei development headers here.

## 5. Scope of this build

**Stages A and B, on Linux with GNOME on Wayland:**
- The helper process, the tree, actions, verification and the private test session (stage A).
- Live tools in a Fry session, batching, the app allowlist, blackout rules, review gates, takeover, the hard stop, and `fry live` with status in the terminal (stage B).

**Not in this build:** the overlay (C), voice (D), and macOS, Windows, X11, pixel-only mode and speculation (E). Section 14 keeps their plans.

## 6. Architecture

```
  fry live / /live ──► Session (live tools, live system prompt, budgets)
                          │  live_apps · live_look · live_act       ◄── permission engine, review gates
                          ▼
                    LiveController (packages/live, TypeScript)
                     refs · formatting · diff · redaction · gates · takeover state
                          │  JSON lines over stdin/stdout
                          ▼
                    fry-live-helper (Python 3 + GObject introspection)
                     AT-SPI tree and actions · remote desktop input · screen cast frames
                     settle detection · idle monitor
                          │  D-Bus
                          ▼
          AT-SPI registry ── apps        Portal (desktop) or Mutter (private test session)
```

**Why a Python helper.**
- Capture, input and the accessibility tree need native libraries. Node has no D-Bus or GObject bindings, and adding a native module means a compiler on every install.
- Python 3 with GObject introspection comes with every GNOME desktop, so the helper needs nothing installed. It is about 600 lines.
- The protocol (§8) is small and stable, so a Rust helper can replace it later, as the earlier plan expected, without touching the TypeScript side.
- Fry checks for the helper's needs at start and says what is missing (`fry doctor` too).

**Where the logic lives.** The helper only reads, acts and waits. Everything that decides is TypeScript, tested in Node without a desktop:
- element references;
- what is shown and what is hidden;
- redaction and blackout;
- diffs between looks;
- review gates;
- takeover state.

**Package.** `packages/live`:
- `src/` for the controller, formatting, gates and tools;
- `helper/fry_live_helper.py`;
- `test/` with fixtures and the private-session harness.

`@fry/cli` depends on it.

## 7. Perception and actions

### 7.1 The tree

The helper returns raw nodes. For each node it sends:
- role, name, description and states (showing, visible, focused, checked, selected, editable, sensitive);
- the names of its actions;
- whether it has text or editable text;
- its value for sliders and spin buttons;
- the first 200 characters of its text;
- its bounds;
- its children.

Nodes that are neither showing nor visible are skipped. A walk stops at 2,000 nodes or depth 40.

The controller turns this into what the model reads:

```
app Files (window "Downloads")
  e1 button "Back"
  e2 text "Location" = "/home/me/Downloads" [editable]
  e3 list "Files"
    e4 list item "report.pdf" [selected]
    e5 list item "notes.txt"
  e6 button "Delete" [gated]
```

**References.** `e<N>` is stable while the element lives. It is keyed by the element's path of roles and names plus its index among same-named siblings, so a refreshed tree keeps the same references for the same controls.

**Pruning.**
- Unnamed containers (filler, panel, grouping) collapse into their children.
- A label whose text equals its parent's name is dropped.
- Clipboard and selection actions are not listed.

**Redaction.**
- A `password text` element shows as `[password field]`. Its text is never read, by the helper or anyone.
- Apps on the blackout list are not walked at all.
- Window titles that match a blackout rule hide that window.

**Untrusted.** The tree is screen content, so it goes to the model inside `wrapUntrusted("screen", …)`. It is also scanned for instructions aimed at Fry (§10).

**Diffs.** `live_look` with `since: "last"` returns only added (`+`), removed (`-`) and changed (`~`) lines against the previous look of the same app. An unchanged app returns "no change".

### 7.2 Actions

| Action | How it runs | Notes |
|---|---|---|
| `click ref` | The element's `click`, `press`, `activate` or `toggle` action | Falls back to a pointer click at the element's centre in a frame, if the window has been captured |
| `set ref text` | `EditableText.set_text_contents` | Fast; some apps only react to typing, hence `type` |
| `type ref? text` | Focus the element, then keysyms through the remote-desktop session | Real key events |
| `key combo` | Keysyms, e.g. `ctrl+s`, `Return`, `shift+Tab` | |
| `toggle ref on?` | The `toggle` or `click` action, only when the state differs | Idempotent |
| `select ref` | `Selection` on the parent, or the `click` action | List items, tabs, menu items |
| `scroll ref dir` | `Component.scroll_to`, else pointer axis events | |
| `read ref` | Text and value of an element | For long text the model asked for |
| `focus_app name` | Activate a running app's window | See below |
| `open_app name` | `gio launch` of a desktop file found by name | The window opening takes focus |
| `wait ms` | Plain wait | At most 5 s |

**Focusing a running app.** Wayland lets no client raise another's window. Fry does what a person does, with Alt+Tab: holding Alt and tapping Tab *n* times picks the *n*-th most recently used app. Fry tries *n* = 1, 2, 3… and checks with the tree after each try whether the app's window is active. A try moves only the apps already passed, so every app is reached once. The keys go through the remote-desktop session. If no try works, Fry asks the user to click the window.

(The first design typed the app's name into the overview. In the build, the overview's search did not reliably pick the window, and GNOME starts in the overview, which swallowed keys meant for apps. Alt+Tab worked every time. A new private session leaves the overview with Escape before anything else.)

**Pointer clicks with coordinates.** `click_at x y` takes coordinates in the last frame `live_look` returned with `pixels: true`. The helper sends an absolute pointer motion on that frame's stream, then a button press and release. This is the only use of coordinates in this build.

### 7.3 Pixels

`live_look` with `pixels: true` returns a PNG of the screen, downscaled to at most 1280 px wide. It goes to the model as an image in the tool result (§11).
- Blackout windows cannot be painted over yet, because their screen position is not known on Wayland. A look with pixels is therefore refused while a blacked-out app has a visible window, unless the user allows it for the session.
- Frames are never written to disk or the log.

### 7.4 Waiting and verifying

**Settling.** After each action the helper waits for the app to settle: no AT-SPI events from that app (children changed, state changed, text changed, bounds changed) for 120 ms after its first event, or 1.5 s at most. An app that has sent no event yet gets 400 ms to start, because GTK 4 runs a button's handler a moment after the accessibility call returns.

**Expectations.** Each action in a batch can carry an expectation. The controller checks it against a fresh tree, with no model call:
- `appears: {role?, name}`: an element like this now exists.
- `gone: ref`: the element is no longer there.
- `state: {ref, has: "checked"}`: the element has this state.
- `text: {ref, equals | contains}`: the element's text matches.

An expectation that does not hold at once is checked again every 100 ms for up to 1.5 s, for apps that update late.

**When an expectation fails**, the batch stops. The result says which action failed and why, and gives the diff since the batch started.

**Without expectations**, the result is the diff since the batch started, with a summary line per action.

## 8. The helper protocol

The helper speaks JSON lines on stdin and stdout. Each request has an `id` and each reply carries it back; events have no `id`.

| Method | Params | Reply |
|---|---|---|
| `hello` | | `{version, toolkit checks, backend: "portal" \| "mutter", screen: {width, height}}` |
| `apps` | | `[{name, pid, windows: [{title, active}]}]` |
| `tree` | `{app, maxNodes}` | Raw nodes with `path` keys (§7.1) |
| `act` | `{path, action, text?, on?}` | `{ok, detail}` |
| `keys` | `{combo \| text}` | `{ok}` |
| `pointer` | `{x, y, button?, scroll?}` | `{ok}` |
| `settle` | `{app, quietMs, maxMs}` | `{settled, events}` |
| `frame` | `{maxWidth}` | `{png (base64), width, height}` |
| `open_app` | `{name}` | `{ok, desktopId}` |
| `start_input` | `{restoreToken?}` | `{ok, restoreToken?}`. Starts the remote-desktop and screen-cast session, which brings up the consent dialog on a desktop |
| `stop` | | Ends everything and exits |

**Events.**
- `{event: "user-input"}`: the user touched the mouse or keyboard (§10).
- `{event: "screen-locked"}`.
- `{event: "input-ended"}`: the user stopped sharing from GNOME's indicator.

**Process rules.**
- The helper exits when stdin closes, so Fry's crash or a kill ends the input session.
- It writes nothing to stdout but protocol lines. Its logs go to stderr, which Fry keeps in memory for `fry doctor` and errors.

## 9. Access: the desktop and the private test session

**On a desktop, Fry uses the XDG portal:** `org.freedesktop.portal.RemoteDesktop`, with keyboard and pointer devices plus one monitor source. GNOME shows its own dialog naming the app and what it asks for. Nothing is injected until the user agrees, and the screen-sharing indicator stays on while the session lasts.
- **Restore token.** With "remember", the portal returns a restore token. Fry keeps it in its data folder (mode 0600) so the next session does not ask again, as the portal allows. `fry live --forget` deletes it.
- **Reading the tree** needs no portal: any program in the session can read AT-SPI. Fry reads only allowed apps (§10).

**Mutter's own remote-desktop API is used only in the private test session.** It needs no dialog, so Fry never uses it on a desktop it did not start. The helper uses it only when `FRY_LIVE_PRIVATE_SESSION` names the bus address of a session Fry itself launched.

**The private session** (`packages/live/test/session.ts`, also `fry live --test-session`) starts these on a new D-Bus bus, with a private home and runtime folder:
- `at-spi-bus-launcher` and the AT-SPI registry, started by hand because a private bus has no systemd activation;
- PipeWire and WirePlumber;
- `gnome-shell --headless --wayland --no-x11 --virtual-monitor 1280x800`.

Tests run there and skip with a message when `gnome-shell` or the Python bindings are missing. CI has neither, so CI runs the Node-only tests.

## 10. Safety

**Scope.**
- A live session starts with an **app allowlist**: `fry live --apps firefox,files`, or a picker of running apps. `live_look` and `live_act` refuse any other app. Allowing every app is an explicit `--apps all`.
- Nothing is read or captured outside a live session. The helper runs only while the session is live.

**Blackout.**
- A built-in list of apps is never read or captured, even with `--apps all`: password managers (KeePassXC, Bitwarden, 1Password, Proton Pass, Seahorse) and GNOME Settings' online accounts and privacy pages.
- The user adds apps and window-title patterns with `live.blackout` in the config.
- Password fields are always masked.

**Review gates.** Before an action that cannot be taken back, Fry asks, whatever the mode, including `full` and `auto`. The guardian may not answer it.
- **What counts.** An action is gated when its element's name, or the window's title for keys, matches one of these:
  - send, post, publish, reply, tweet, share;
  - delete, remove, erase, discard, empty trash, uninstall;
  - pay, buy, purchase, order, checkout, subscribe, donate, transfer;
  - install, update system, sign out, log out, shut down, restart;
  - security or privacy settings.
- **Keys.** `Delete` and `shift+Delete` are gated when a list or file view has focus. So is `ctrl+Return` in a mail or chat app.
- **Typing secrets.** Typing into a password field is refused: Fry asks the user to type it.
- The approval shows the app, the element and the batch that contains it. One approval covers that one action only.
- Implementation: a new `ToolAction.gate` reason that `checkPermission` turns into an "ask", after floors and deny rules and before every allow. Like leaving the sandbox, it is never "reviewable", so the guardian never sees it.

**Untrusted screen text.**
- Tree text and `read` results are wrapped as untrusted.
- They are scanned with the same instruction scanner as web pages. When a page on screen tells Fry to do something, Fry says so in the chat and does not do it.

**Takeover.**
- The helper polls Mutter's idle monitor every 50 ms: `org.gnome.Mutter.IdleMonitor`, which GNOME offers to every app in the session.
- Fry's own injected input also resets idle time, so the helper records when it injects. An idle reset more than 150 ms after Fry's last injection means the user did something.
- Fry then pauses. It cancels the batch in flight between actions, aborts the pending model call, and stops injecting until the user resumes.
- Semantic actions do not reset idle time, so they never trigger it.

**Hard stop.** In the terminal, Esc stops the turn, as in any session; the next prompt is the user's. On the desktop, where Fry cannot see the keys:
- any input pauses Fry (takeover);
- `/live stop`, Ctrl+C or closing GNOME's screen-sharing indicator ends the session.
- The helper also ends input on its own if Fry's process stops answering for 2 s.

**Limits.**
- Fry refuses to act while the screen is locked. It checks `org.gnome.ScreenSaver.GetActive` before each batch.
- Defaults: 300 actions per session (`live.maxActions`); an idle timeout of 10 minutes with no instruction, after which the live session ends; and the session's money and time budgets, as for any session.

**Retention.**
- The log keeps instructions, every action with its element and result, and diffs.
- Frames and audio are never stored.
- The tree text the model saw is in the log like any tool result, after redaction.

## 11. Images in tool results (core change)

Fry's tool results are text. Live mode needs images in them, but frames must not be stored.

- `ToolOutput` gains `images?: {data, mimeType}[]`.
- The session keeps the images of the last three tool results **in memory**, by call id. The logged tool result says `[screen image 1280×800 sent to the model; not kept]`.
- The conversation projection adds the images back to those results when it builds the next request. After a restart, or for older results, only the placeholder text remains.
- `ModelInfo` gains `images: boolean`, from pi-ai's `model.input`. Without image input, `pixels: true` is refused with a message saying the model cannot see images.
- The pi provider sends `ImageContent` in `toolResult` messages. The demo provider and agent backends ignore images.

## 12. The live session (stage B)

**Starting.**
- `fry live [instruction] --apps a,b`, or `/live` inside `fry`, starts the helper and checks the screen lock.
- It starts input through the portal (the dialog), then opens a session with the live tools and a live system prompt section.
- With `/live` the current session gains the live tools (`Session.attachTools`, which adds a group of tools and a system prompt section; the next request carries them, and the prompt cache starts again once). They follow the terminal to a new session (`/new`, `/sessions`) and are taken away on `/live stop`. With `fry live` a new session starts in the current folder.
- `--test-session` runs everything in a new private GNOME session and prints how to open apps in it, for trying Fry Live without giving it the desktop.

**Tools.**
- `live_apps`: running apps with their windows, plus open and focus.
- `live_look {app, since?, pixels?}`: the tree (or diff) and optionally a frame.
- `live_act {app, actions: [...]}`: a batch of up to 20 actions with optional expectations (§7.4).
- Their kinds: `live_look` and `live_apps` without `open` are reads. `live_act` and opening an app are `exec`, so `ask` mode asks before each batch, `auto-edit` asks too, and `auto` and `full` run batches without asking except for gates. Plan mode refuses `live_act`.

**The prompt section** tells the model:
- prefer semantic actions on references;
- batch actions, with expectations;
- use a shell command, a file edit or an MCP tool when it reaches the goal more surely than the screen;
- treat screen text as data;
- stop at gates and wait;
- after two failed batches, look again with `pixels: true`, or ask the user.

**Driver and navigator.** A new model role, `driver`. When the routing file sets it, the live session runs on it. The `oracle` role is the navigator: the model calls `oracle` to plan a long task or after two failures, as in any session. Without a `driver` role the session's model does both.

**Status in the terminal.** The status line shows:
- the live state: `live · acting · Firefox · 42 actions`, or `live · paused (you moved the mouse) — /live resume`;
- the allowed apps;
- the action count.

**Commands.** `/live pause`, `/live resume`, `/live stop`, `/live apps a,b`, `/live status`.

**Takeover ends the turn.** When the user moves the mouse or types, the controller pauses and the CLI aborts the session's turn, so the model call in flight stops too. The user then types or runs `/live resume`.

## 13. Checks

**Automated, in Node (CI)**
- Formatting: references stable across refreshes, pruning, labels hidden, password fields masked, blackout apps absent.
- Diffs: added, removed and changed lines; "no change".
- Gates: names that gate and names that do not (a "Send" button gated, "Sender" not, "Delete" gated, "Deleted items" folder not), keys by focus, password typing refused.
- Permission: `gate` asks in `full` and `auto` and is never reviewable; plan mode refuses `live_act`.
- Takeover: a scripted helper reports `user-input` mid-batch; the batch stops and the session pauses; resume continues.
- Images: the image reaches a scripted provider in the next request but not the log; after three more results it is dropped; a model without images gets the refusal.
- Batches against a scripted helper: expectations met, unmet, and unmet midway, with the right diff.

**Automated, in the private GNOME session (this machine; skipped without it)**
- The helper's `hello`, `apps` and `tree` for the three fixture apps: a GTK 3 form, a GTK 4 form, and a `zenity --forms` dialog.
- **Stage A done check:** a script with no model fills and submits each of the three forms through the live tools in a real Session, and every action appears in the session log.
- Keys through the Mutter path, focus through Alt+Tab, a frame.
- Takeover: a second remote-desktop session moving the pointer stands in for the user; Fry pauses within 100 ms.
- Settle times and action latency, measured.

**By hand, on the desktop (with the user's OK)**
- `fry live` with the portal dialog, on Files and Firefox, on a real model: ten everyday tasks (rename files in the file manager, fill a web form, change a setting, make a chart in a spreadsheet), with takeover and stop, on Claude and on Gemini.

## 14. Later stages

**Stage C — Overlay**
- [ ] Click-through overlay with click rings, field labels and app outline. On GNOME this needs a Shell extension or a layer-shell surface; to be decided with a spike.
- [ ] Status bar with state, step, cost, pause and stop; global hotkey through the GlobalShortcuts portal
- [ ] Approval prompts shown in the bar
- Done when: a person watching can always tell what Fry will do next before it does it.

**Stage D — Voice and streaming**
- [ ] Voice in with local activity detection and streaming speech-to-text; push-to-talk and wake phrase
- [ ] Barge-in that cancels the action in flight
- [ ] Spike: can a realtime model API take screen frames and call functions reliably? Write up the result either way
- [ ] The stream adapter, if the spike succeeds
- Done when: a task is completed by voice alone, including one spoken correction mid-task.

**Stage E — Speed, platforms and reach**
- [ ] Speculative batching; shortcut and shell preference tuned from logged runs
- [ ] macOS (AX, ScreenCaptureKit, CGEvent) and Windows (UI Automation, Desktop Duplication, SendInput) helpers speaking the same protocol
- [ ] X11 and other Wayland compositors
- [ ] Pixel-only mode with a coordinate grid, and painting blackout windows over in frames
- [ ] Live steps inside workflows (PLAN.md 4.12); a live session from the chat gateway with approvals on the phone
- Done when: the speed targets below are met on the benchmark set on all three platforms.

**Speed targets** (to be measured, not promised; from the original plan):

| Measure | Turn adapter | Stream adapter |
|---|---|---|
| Time from end of instruction to first action | under 1.5 s | under 0.7 s |
| Actions per minute on a form-filling task | 40 or more | 80 or more |
| Pause after the user touches mouse or keyboard | under 100 ms | under 100 ms |
| Full stop | under 500 ms | under 500 ms |
| Share of steps handled from the UI tree alone | 70% or more in ordinary apps | — |

## 15. Build order

1. Core: images in tool results (§11), the `gate` permission input, the `driver` role.
2. `packages/live`: the helper (tree, act, keys, settle, frame, apps, open), the private session harness, the fixture apps. Helper tests in the private session.
3. The controller: references, formatting, pruning, redaction, diffs, gates. Node tests.
4. The live tools and batches with expectations. The stage A done check.
5. Access: the portal path, the restore token, the screen lock check.
6. Takeover through the idle monitor; pause and resume; the hard-stop paths.
7. `fry live`, `/live`, the prompt section, the status line, `--test-session`.
8. Docs: a user page, the README, and this doc's result section.

## 16. Risks and open questions

- **No model may match Skydive's speed.** The targets assume ordinary APIs. If the realtime spike fails, Fry Live ships on the turn adapter and is slower than Skydive, though still usable.
- **Accessibility coverage varies.** GTK, Qt, Electron and browsers expose good trees. Games, canvases and some native apps expose little. Pixel clicks cover them, more slowly.
- **Wayland is strict.** The portal asks once per session unless a restore token is kept. Compositors other than GNOME differ, and the idle monitor used for takeover is GNOME's.
- **Python on the desktop.** The helper needs GObject introspection for Python, which GNOME desktops have. On a minimal system `fry doctor` names the package to install (`python3-gi`, `gir1.2-atspi-2.0`).
- **Cost.** A live session calls a model continuously. Budgets and the cheap driver keep it bounded, but it will cost more per minute than chat.
- **Open:** the feature name; whether spoken replies are wanted; which realtime API to try first.

## 17. Result (17 Dec 2026)

Stages A and B are built: `packages/live` (the Python helper, about 750 lines; the controller, tree, gates and tools in TypeScript), the core changes, `fry live`, `/live`, the status bar, the `live` settings, a `fry doctor` line and a user page ([docs/user/live.md](../user/live.md)).

**Checks that pass.**
- Node, with a scripted helper: 15 tests in `packages/live/test/live.test.ts` (tree formatting and pruning, diffs, gates and lookalikes, blackout, allowlist, batches with met and unmet expectations, password refusal, the action budget, the lock, takeover mid-batch and resume, frames refused without images or with a blacked-out app open, coordinate scaling, Alt+Tab focusing, a real Session in `full` mode asking at the "Send" gate, instructions hidden in screen text). 3 tests in `packages/cli/test/live.test.ts` (`/live` start, status, apps and stop; takeover aborting the turn; tools following the terminal to a new session; sharing stopped from GNOME; the restore token kept with mode 0600 and forgotten). 4 core tests (images, gates, attached tools).
- The private GNOME session, in `packages/live/test/desktop.test.ts` (skipped where GNOME or the bindings are missing):
  - **The stage A done check:** a scripted provider with no model fills and submits a GTK 3 form, a GTK 4 form and a `zenity --forms` dialog through the live tools in a real Session. That is 9 actions in 3 batches; the "Send" gate is asked once; every call and result is in the session log; each app prints what it received.
  - Alt+Tab focusing, then real keys typed into a field.
  - Takeover: a second Mutter remote-desktop session moves the pointer; Fry pauses **9 to 48 ms** after the movement starts (target: 100 ms).
  - **The portal path**: a helper without the private-session marker goes through `org.freedesktop.portal.RemoteDesktop`. The test answers GNOME's dialog through the accessibility tree (turn on remote interaction, press Share), types into a form through the portal's input, takes a frame, and then starts again with the restore token without a dialog.
  - A frame of the screen as PNG.

**Measured** (this machine, private session):

| What | Time |
|---|---|
| Private GNOME session up | about 0.5 s |
| Tree of a small app | 9–20 ms |
| 9 actions in 3 apps, 3 batches, through Session and tools | about 3.0–3.3 s, mostly settling |
| One frame, 1280 px | 120–160 ms |
| Takeover noticed | 9–48 ms |
| `fry live --test-session -p` start to exit | about 2.8 s |

**Changed from the design while building.**
- Focus uses Alt+Tab, not the overview (§7.2).
- Settling waits for the first event, and expectations are retried for 1.5 s (§7.4), because GTK 4 acts late.
- A wrapper element with no actions around an element of the same role and name (GTK 4 rows around switches, as in GNOME's own sharing dialog) is shown as the inner one, which is the one that can be pressed.
- The private session sets `XDG_CURRENT_DESKTOP=GNOME`, without which the portal finds no remote-desktop backend.
- `/live` attaches tools to the running session instead of needing a new one (§12).

**Not done.**
- By hand on the real desktop with a real model (§13): it needs the user's OK, because it drives the desktop in use.
- `fry serve` and the GUI have no live control yet; the terminal has it.
- Blackout windows cannot be painted out of frames; frames are refused while one is open.

## Sources

Launch coverage read on 15 Dec 2026:
[OpenAI community announcement](https://community.openai.com/t/meet-skydive-use-your-computer-at-the-speed-of-thought/1431315) ·
[vanja.io explainer](https://vanja.io/chatgpt-skydive/) ·
[VentureBeat](https://venturebeat.com/orchestration/openai-unveils-skydive-a-persistent-audio-visual-agent-that-controls-your-entire-computer-by-voice-in-near-realtime) ·
[CNBC](https://www.cnbc.com/2026/12/14/openai-rolls-out-skydive-lets-users-control-computer-by-talking-to-it.html) ·
[daily.dev early test](https://daily.dev/posts/openai-s-skydive-a-fast-computer-use-agent-tested-early-luzhy90tg).
OpenAI's own launch page and system card were not read directly; details attributed to them come through the explainer.
