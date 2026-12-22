# Phase 10 — Hey Fry: a voice assistant that is always there

**Status:** built 22 Dec 2026, on the branch `hey-fry`. Section 12 says what was checked, and what was not.

**Goal:** say "Hey Fry" at any time. An animation shows that Fry is listening. Say what you want, and Fry does it on the computer: opens and uses apps, answers questions, controls the system, runs commands, remembers things. The same on macOS, Linux and Windows, started from an icon, a hotkey or at login.

**Depends on:** Phase 5 (memory, jobs), Phase 8 (live control, voice), Phase 9 (the macOS driver, the installer).

---

## 1. What this phase adds

| Area | What the user gets |
|---|---|
| **`fry hey`** | A background assistant. It sleeps until it hears its name or the hotkey, does the task, answers aloud, and sleeps again |
| **Names** | "Hey Fry" from the start; "Friday", "Jarvis", "Edith" or any name with `assistant.names` |
| **The orb** | An animation at the bottom of the screen while Fry is awake: listening, thinking, working, speaking, asking |
| **Quick commands** | Time, volume, music, timers, opening apps and sites, locking the screen: done at once, without a model, free and offline |
| **Everything else** | The model, with live control of all apps, the shell, files, the web, memory and past sessions |
| **Shortcuts** | `fry shortcuts install`: an icon for Fry and one for Hey Fry, a hotkey, and optionally a start at login |
| **Windows** | `install.ps1`, a Windows driver, and the same assistant |

What the assistants in the films do, and where it comes from here:

| They… | Fry |
|---|---|
| answer to their name, and talk back | wake name, spoken replies, follow-up without the name |
| run the house's machines | live control of any app, system controls, shell |
| see what you see | `live_look`, with a picture when the model reads images |
| know you and your past | `USER.md`, `MEMORY.md`, search over all sessions |
| brief you in the morning | "good morning": time, battery, timers, today's jobs |
| tell you things before you ask | timers and reminders are spoken when due |
| ask before something serious | the rules in §6 |

Not in this phase: controlling a house (Home Assistant fits as an MCP server), recognising who is speaking, and calling people.

## 2. Rules that shape it

1. **Nothing heard while asleep leaves the computer.** Standby needs local speech to text. With only a cloud service set up, "Hey Fry" is off and the hotkey is the way to wake it. No audio is written to disk, and words not meant for Fry are neither logged nor shown.
2. **It is always visible when it listens for a command.** The orb shows from the moment the name is recognised until Fry sleeps.
3. **It starts only when asked.** Start at login is a separate choice. `fry hey stop` ends it.
4. **Risky actions are asked aloud, in code.** The model does not decide what is risky (§6).
5. **A locked screen means deaf.** Nobody can use Fry past the lock screen.

## 3. Parts

```
 fry hey ── Assistant (state machine) ── VoiceControl ── helper: microphone, orb, live control
    │                │                        └── local speech to text (whisper-server, kept loaded)
    │                ├── quick commands ── system controls
    │                └── session (model) ── live tools, `pc` tool, core tools, memory
    └── hey.json: pid, for `fry hey stop | status | talk`
```

- One helper process does it all. macOS serves pictures to one driver only (Phase 9 §9), and one microphone is enough.
- **States:** `asleep → listening → thinking → working → speaking → listening (follow-up) → asleep`, and `asking` while a risky action waits for yes or no.
- **Follow-up:** after a reply Fry listens for 8 seconds without its name (`assistant.followUpSeconds`; 0 turns it off).

## 4. Hearing its name

Measured here on synthesized speech, whisper `base.en`, 8 threads:

| Way | "Hey Fry, open Firefox" |
|---|---|
| `whisper-cli`, started for each utterance | 1.4 s |
| `whisper-server`, model kept loaded | 0.68 s |
| the same, with a 10-second window (`audio_ctx` 512) | **0.23 s** |

- Fry starts `whisper-server` on a free port of 127.0.0.1 and stops it on the way out.
- The helper sends the first 1.3 s of an utterance as soon as it has them. If the name is in them, the orb appears while the user is still talking.
- **The name must come first**, after "hey", "ok" or nothing. After "hey", spellings that sound alike count too (frye, fri, frie). Without it only the exact name does. "Would you like some fries" does not wake it.
- No hint is given to the model about the name: with one, noise turns into the name.

## 5. Quick commands

Matched by plain rules on the whole sentence, never on a part of it: "turn the volume down" is one, "write that the volume went down" goes to the model. Anything not matched goes to the model, with the same actions as a tool (`pc`), so "make it a bit quieter and play something calm" works too.

Time and date · battery · volume up, down, to a number, mute · play, pause, next, previous · open an app or a site · search the web · timers and reminders · lock the screen · good morning · what can you do · stop, never mind, go to sleep.

## 6. What it may do without asking

The user's choice: ask for risky things only. The session runs in `ask` mode, and the assistant answers each request by these rules:

| Request | Answer |
|---|---|
| Anything with a review gate (send, delete, pay, install, security: Phase 8 §10) | asked aloud |
| Live control without a gate | allowed |
| Typing into a terminal, or keys that open a place to type a command (Win+R, Alt+F2) | asked aloud: it is a shell command by another way |
| `pc` actions; ending the session, shutting down, sleeping | allowed; asked aloud |
| A new file | allowed |
| Changing or replacing a file | asked aloud |
| A shell command that only reads | allowed, as everywhere |
| Any other shell command | asked aloud |
| Reading a web page with an ordinary address | allowed |
| A web address over 200 characters, which could carry data out | asked aloud |
| Anything not in this table | asked aloud |

The question is spoken and shown on the screen with buttons. "Yes" allows it once. "No", silence for 30 seconds, or anything else does not.

## 7. The orb

| State | Look |
|---|---|
| listening | a glowing ring that breathes |
| thinking | a comet turning around it |
| working | orange, with the current step below |
| speaking | waves |
| asking | yellow, with the question |

macOS: a click-through panel drawn with Core Animation. GNOME: the overlay extension, version 2. Windows: a layered, click-through window. It takes no focus and no clicks, and is left out of Fry's own pictures. Where there is none (GNOME without the extension, other desktops), a notification says that Fry is listening.

## 8. Shortcuts

`fry shortcuts install [--login]`, `fry shortcuts remove`, `fry shortcuts status`.

| | Icons | Hotkey | Login |
|---|---|---|---|
| Linux | `.desktop` files in the user's applications | Super+Alt+Space (GNOME custom shortcut running `fry hey talk`) | `~/.config/autostart` |
| macOS | `Fry.app` and `Hey Fry.app` in `~/Applications` | Control+Option+Command+Space, held by the driver | a LaunchAgent |
| Windows | Start menu | Ctrl+Alt+Space | the Startup folder |

Every file carries a mark, and `remove` deletes only marked ones.

## 9. Windows

Fry has run on Windows only inside WSL, where it cannot see Windows apps. Natively it needs:
- **`install.ps1`:** `irm …/install.ps1 | iex`. The same checks as `install.sh`, with its own Node.js.
- **The driver:** C#, compiled by the compiler every Windows has (`csc.exe` of .NET Framework 4), so there is nothing to install. UI Automation for reading and acting, `SendInput` for keys, the same JSON-lines protocol.
- **The shell:** Git for Windows' bash. No fallback to PowerShell: the model writes bash, and the rules that sort commands into harmless and risky read bash. Without it, the shell tool says how to install it.

## 10. Settings

```json
{ "assistant": { "names": ["fry"], "speak": true, "followUpSeconds": 8, "model": "sonnet", "apps": "all" } }
```

Speech to text is `live.voice.stt`, as before. `fry hey setup` checks what is there and offers the rest.

## 11. Order of work

1. The assistant on Linux: wake name, quick commands, `pc`, approvals aloud, `fry hey`.
2. The orb on GNOME and macOS.
3. Shortcuts.
4. Windows: installer, then driver, then orb.
5. Tests on GitHub's Macs and Windows, docs.

## 12. Results

Checked on 22 Dec 2026 on this computer (Ubuntu, GNOME 51) and on GitHub's machines (macOS 15 on Apple silicon, Windows Server 2025).

**From end to end, on all three systems.** A recording made with a synthetic voice, played in real time: talk that is not for Fry, "Hey Fry, what time is it?", "Hey Fry, put Porto in the name and send the form", and "Yes". The speech model, the orb, the driver and the app are real; the model that thinks is scripted. Fry slept through the talk, told the time, filled in the form, asked before Send, and sent it after "Yes".

| | macOS (3 cores) | Windows (4 cores) |
|---|---|---|
| One sentence to text | 0.4 to 0.9 s | 0.9 to 1.0 s |
| Orb after the start of "Hey" | 1.5 s | 1.9 s |
| Time told after the question ended | 1.2 s | 0.8 s |
| Asked aloud after the request ended | 1.5 s | 1.7 s |

The early check waits for 1.3 s of speech, so the orb comes while the user still talks. These are virtual machines with few cores; a sentence takes 0.2 s on this computer.

**The Windows driver** passes 23 tests against a WinForms and a WPF window, Notepad, Edge and Chrome. Its compile takes 1.1 s, once. Reading Notepad takes 16 ms, a web page 0.1 to 0.9 s, and the WinForms test window, with a list of 500 lines, about 1 s.

**The macOS driver** passes its 22 tests, now with the orb.

**The icons.** On macOS and Windows a test opened Hey Fry from its icon: it started listening, a second click did not start a second one, it took a typed request, and it stopped. The icons and login entries are removed again.

**The Windows installer** was run in Windows PowerShell 5.1 into a folder with a space and an accent in its name, with Fry's own Node.js, twice, and removed again.

What the hosted machines showed that this computer could not:
- whisper waits by spinning, so eight threads on three cores never finished a sentence. It now gets no more threads than the computer has cores, and is warmed up at the start.
- The same voice was heard as "Hey Fry" in the first second and as "Hey, for I, what time is it?" in the whole sentence. What stands where a recognised name was is now dropped.
- The newest whisper.cpp releases have no programs for Windows. `fry hey setup` names one that does, and the tests run the commands it prints.
- Old Windows lists change when told to and do not tell their app. Fry now sends the app the message a click would have.
- UI Automation once left a question about a new window unanswered. Each read has a time limit and is asked again.
- An editor that puts a star in its window's title made every element in it new. A window that only changed its title keeps its references, on every system.

**Fry's other tests on Windows.** They had never run there. The first run failed 83 of 1,272. Most failures belong to the tests (shell scripts as fixtures, Unix file modes); these were faults in Fry, now fixed:
- Agents installed by npm (Codex, some Claude Code installs) are batch files, which Node does not start by name, so Fry could not use them as its model. The program inside is now started directly.
- Background jobs wrote nothing to their log.
- Path rules such as `read(~/.ssh/**)` and `read(.env*)` missed the same file in other letters or slashes.
- The file tools did not take a path as bash prints it (`/c/Users/…`).
- `fry trust` accepted nothing, and stopping an agent left what it had started running.

Added on the way: typing that runs a command (a terminal, also as a panel in an editor; Explorer's address bar) is a gate in every mode, and "Don't save" counts as deleting.

**Not checked:**
- The three desktop tests in a private GNOME session passed on this computer, but not again after the last fixes: its programs had used up the file watchers one user may have.
- A real microphone and a person's voice, on any system. The hosted machines have none.
- A person's own Mac: the permission prompts for "Hey Fry" as an app of its own, and more than one screen.
- A real model behind the assistant on macOS and Windows; the scripted one stands in.
- The start at login itself (the entries are written and correct, nobody logged in).
- Windows 10, Windows on ARM, Store apps, and Windows' voice through a loudspeaker.
