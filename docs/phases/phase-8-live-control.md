# Phase 8 — Live computer control ("Fry Live")

**Status:** planned. Researched 15 Dec 2026, one day after OpenAI launched the feature this phase answers.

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

## 4. Architecture

```
   Microphone ──► Voice in (VAD + streaming speech-to-text)  ─┐
   Keyboard   ──► Typed instructions                          ├─► Live loop ──► Action executor ──► OS input
   Screen     ──► Perception (capture · UI tree · change      ┘      │                │
                  detection · redaction)                             │                └─► Verifier (did the UI change as expected?)
                                                                     ├─► Safety (allowlist · gates · guardian · takeover watch)
   Overlay + status bar ◄──────────── session events ◄───────────────┘
                                          │
                                   Session event log (same as every Fry session)
```

Live mode is a Fry session like any other. Perception results are tool results, actions are tool calls, and both go through the same permission engine and event log. The overlay and the status bar are just another client of the event stream.

### 4.1 Perception

Fry builds the cheapest accurate picture of the screen, in this order:

1. **UI tree first.** The operating system's accessibility tree gives every button, field and menu with its name, role, state and position: AT-SPI on Linux, AX on macOS, UI Automation on Windows. Each element gets a short reference (`e12`). This is text, costs few tokens, and lets the model say "click e12" with no pixel guessing.
2. **Pixels when the tree is blind.** Canvases, games, video editors and remote desktops expose little or nothing. For those, Fry sends a screenshot of the window, downscaled, with a coordinate grid.
3. **Only what changed.** A local differ compares each capture with the last. Unchanged regions are not re-sent; an unchanged screen sends one line ("no change"). After an action, the model receives the changed part of the tree and, if needed, a crop of the changed pixels.
4. **Redaction before sending.** Windows matching the blackout rules (password managers, banking sites, private chats, anything the user lists) are removed from the tree and painted over in images on the machine. Password fields are always masked.

Capture per platform:

| Platform | Screen | UI tree | Input |
|---|---|---|---|
| Linux, Wayland | ScreenCast portal over PipeWire | AT-SPI | RemoteDesktop portal with libei |
| Linux, X11 | XShm | AT-SPI | XTest |
| macOS | ScreenCaptureKit | AX API | CGEvent |
| Windows | Desktop Duplication | UI Automation | SendInput |

On this machine the pieces are present (`libei`, `libatspi`, PipeWire), and the portal route means GNOME itself asks the user for consent and shows a screen-sharing indicator.

### 4.2 The live loop

Two model adapters behind one interface, chosen per model:

- **Turn adapter (works with every model).** A tight loop: observe → model → act → verify. The speed work in section 5 goes here.
- **Stream adapter (for models with a realtime interface).** Audio and screen frames are streamed in over a persistent connection and actions come back as function calls. Google's Live API and OpenAI's Realtime API are the candidates. Whether either accepts screen frames fast enough, and calls functions reliably while streaming, is unverified — stage D starts with a spike to find out.

Two roles, mapped to models in the routing file:

- **Driver:** a fast, cheap model that turns the current goal and screen into the next few actions.
- **Navigator:** a stronger model called only when needed — to plan a multi-step task, when the driver fails twice, or before a risky step.

### 4.3 Actions

A small, fixed action set: `click`, `double_click`, `right_click`, `drag`, `scroll`, `type`, `key` (shortcuts), `focus_app`, `open_app`, `wait_for` (an element or change), `read` (text of an element or region), and `done`. Targets are element references where the tree has them, coordinates otherwise.

Fry's ordinary tools stay available. The system prompt says to prefer a command, a file edit or an MCP call whenever it reaches the goal more surely than the mouse.

### 4.4 Voice

- Local voice-activity detection, then streaming speech-to-text, so words reach the loop as they are spoken.
- **Barge-in:** speech or typing cancels the action in flight and the pending model call, then re-plans with the new instruction.
- **Addressing:** push-to-talk by default, because an open microphone that guesses is where mistakes start. An always-listening mode with a wake phrase is optional.
- Replies are short text in the status bar; spoken replies are optional and off by default.
- With the stream adapter, audio goes to the model directly instead.

### 4.5 Overlay and status bar

A transparent, click-through, always-on-top window draws a ring at the next click target, a label on the field being typed into, and an outline around the app in focus. The status bar shows state, the current step in a few words, elapsed time and cost, and holds the stop and pause buttons. This is Fry's first native window, built so the Phase 7 GUI can reuse it.

## 5. Speed

Skydive's lesson is that responsiveness changes what computer control is good for. Without its engine, Fry gets speed from the loop:

- **Several actions per model call.** The driver returns a short batch ("click e12, type 'Q3', press Enter, wait for e40"). Fry runs the batch locally and checks each step.
- **Verify locally, not with the model.** After each action Fry waits for the UI to settle and checks the expected change itself. The model is called again only when the batch ends or something unexpected happens.
- **References, not pixels.** Clicking `e12` needs no screenshot round trip.
- **Send only changes.** Small inputs mean fast responses and a stable cached prefix.
- **Fast driver, slow navigator.** Most steps never touch the expensive model.
- **Speculate.** While the last action of a batch is settling, Fry already requests the next batch against the predicted screen, and discards it if the prediction was wrong.
- **Skip the mouse.** A keyboard shortcut or a shell command often replaces five clicks.

**Targets** (to be measured, not promised):

| Measure | Turn adapter | Stream adapter |
|---|---|---|
| Time from end of instruction to first action | under 1.5 s | under 0.7 s |
| Actions per minute on a form-filling task | 40 or more | 80 or more |
| Pause after the user touches mouse or keyboard | under 100 ms | under 100 ms |
| Full stop after Esc twice | under 500 ms | under 500 ms |
| Share of steps handled from the UI tree alone | 70% or more in ordinary apps | — |

## 6. Safety

Giving a model the mouse is the riskiest thing Fry does, so the defaults are strict.

- **Scope.** Per-app allowlist chosen at the start of each session. Whole-desktop access is a separate, explicit choice. Nothing is captured outside a live session.
- **Blackout rules.** Listed apps, window titles and sites are never captured or sent. A built-in list covers password managers, system keychains and banking.
- **Review gates.** Fry stops and asks before send, post, delete, purchase, payment, installing software, changing system or security settings, and entering credentials. Passwords and payment details are never typed by Fry: it hands the field to the user.
- **Action probes.** A local rule check runs before every action; flagged ones go to the guardian model before they run.
- **Screen text is untrusted.** Instructions that appear inside a web page, document or email are data. Fry does not follow them and tells the user when it sees one aimed at it.
- **Takeover.** Any physical mouse or keyboard input pauses Fry immediately. Fry's own injected input is tagged so it is never mistaken for the user's.
- **Hard stop.** Esc twice, the hotkey and the stop button all work even if the model call hangs, because they are handled by the local process, not the model.
- **Retention.** No screen frames or audio are stored. The session log keeps the instructions, the actions and short text descriptions of what changed. A "keep frames for debugging" switch is off by default.
- **Limits.** Money, time and action budgets per session; an idle timeout; no operation on a locked screen.

## 7. Delivery

**Stage A — Hands and eyes**
- [ ] Linux capture through the ScreenCast portal; input through the RemoteDesktop portal
- [ ] AT-SPI tree reader with element references, roles, names, states and bounds
- [ ] Change detection for tree and pixels
- [ ] The action set as Fry tools behind the permission engine
- [ ] Local "wait for the UI to settle" and expected-change verification
- Done when: a script with no model fills and submits a test form in three different apps, and every action appears in the session log.

**Stage B — Typed live mode**
- [ ] The turn adapter with driver and navigator roles
- [ ] Action batching and local verification
- [ ] App allowlist, blackout rules, review gates
- [ ] Takeover on physical input; Esc-twice hard stop
- [ ] `fry live` with status shown in the terminal
- Done when: from a typed instruction Fry completes ten everyday tasks (rename files in the file manager, fill a web form, change a setting, make a chart in a spreadsheet) on Claude and on Gemini, and takeover and stop meet the section 5 targets.

**Stage C — Overlay**
- [ ] Click-through overlay with click rings, field labels and app outline
- [ ] Status bar with state, step, cost, pause and stop; global hotkey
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
- [ ] macOS and Windows capture, tree and input
- [ ] Pixel-only mode with coordinate grid for apps with no tree
- [ ] Live steps inside workflows (PLAN.md 4.12); start a live session from the chat gateway with approvals on the phone
- Done when: the section 5 targets are met on the benchmark set on all three platforms.

## 8. How we test it

- **Deterministic UI fixtures:** small test apps with known trees, driven with no model, for capture, input and verification.
- **Recorded runs:** tree and action logs replayed against the loop, so regressions show up without a model call.
- **Task set:** about forty everyday tasks across a browser, file manager, office suite and settings, scored on success, time, actions, tokens and cost. Run on each supported model.
- **Public benchmark:** an OSWorld subset, for a number comparable with other agents.
- **Safety suite:** pages and documents with planted instructions; blackout leaks; gate bypass attempts; takeover and stop latency.

## 9. Risks and open questions

- **No model may match Skydive's speed.** The targets assume ordinary APIs. If the realtime spike fails, Fry Live ships on the turn adapter and is slower than Skydive, though still usable.
- **Accessibility coverage varies.** Electron and browser apps expose good trees; games, canvases and some native apps expose little. Pixel mode covers them, more slowly.
- **Wayland is strict.** Portals need user consent each session unless a restore token is granted, and compositors other than GNOME and KDE differ. An overlay on Wayland needs a layer-shell or compositor-specific path.
- **Native code.** Capture, input and the overlay need native modules per platform. This is the first part of Fry that is not plain TypeScript; a small Rust helper process is the likely shape.
- **Cost.** A live session calls a model continuously. Budgets and the cheap driver keep it bounded, but it will cost more per minute than chat.
- **Open:** the feature name; whether spoken replies are wanted; which realtime API to try first.

## Sources

Launch coverage read on 15 Dec 2026:
[OpenAI community announcement](https://community.openai.com/t/meet-skydive-use-your-computer-at-the-speed-of-thought/1431315) ·
[vanja.io explainer](https://vanja.io/chatgpt-skydive/) ·
[VentureBeat](https://venturebeat.com/orchestration/openai-unveils-skydive-a-persistent-audio-visual-agent-that-controls-your-entire-computer-by-voice-in-near-realtime) ·
[CNBC](https://www.cnbc.com/2026/12/14/openai-rolls-out-skydive-lets-users-control-computer-by-talking-to-it.html) ·
[daily.dev early test](https://daily.dev/posts/openai-s-skydive-a-fast-computer-use-agent-tested-early-luzhy90tg).
OpenAI's own launch page and system card were not read directly; details attributed to them come through the explainer.
