# Phase 9: Fry Live on macOS, and a one-line install

**Goal.** Fry Live drives apps on a Mac as it does on Linux, quickly and without guessing, and anyone can install Fry with one command on a machine that has nothing set up.

**Depends on.** Phase 8 (the controller, gates, tools, voice and the helper protocol, §8 there) and Phase 6 §7 (release tarballs, `install.sh`, `fry update`).

## 1. Scope

| In | Out |
|---|---|
| A native macOS driver speaking the Phase 8 protocol | Windows (a driver, or Fry itself outside WSL) |
| Marks, status bar item, approvals and hotkeys, built into the driver | A Mac App Store or notarised app |
| Voice detection from the microphone; replies read with `say` | Apple's own speech recognition |
| Compiling and testing on GitHub's hosted Macs | A private test session (macOS has none) |
| An installer that brings its own Node when needed | Homebrew, npm and other package managers |

## 2. The driver: decisions

**Swift, compiled, one process.** Python with PyObjC would need installing on every Mac and is slower per call. The driver is a small Swift program in `packages/live/macos`, built with `swiftc` alone (no Xcode project, no packages). It needs macOS 14 or later, for ScreenCaptureKit's single-frame capture.

**Where the binary comes from.** Releases carry a universal binary (Apple silicon and Intel), built and signed ad hoc by the release workflow. A git checkout on a Mac compiles it on first use and keeps it by a hash of the sources; that needs Apple's command line tools (`xcode-select --install`).

**The controller does not change its rules.** The driver translates macOS roles to the names the Linux helper uses (`AXButton` → `button`, `AXSheet` → `dialog`), so pruning, references, diffs, gates and expectations are the same code on both systems.

**The overlay is part of the driver.** On GNOME only the shell can draw over other windows, so Phase 8 needed an extension. On macOS any program may, so the driver draws marks, a menu bar item and approvals itself. It answers the same `shell` methods the extension does. Nothing to install.

## 3. Fast

Every accessibility read is a message to the app, answered on its main thread. Time is the number of messages.

- **One message per element.** All attributes of an element are asked for together (`AXUIElementCopyMultipleAttributeValues`), then its children, and only for elements that can have any worth showing.
- **Only what is visible in long lists.** Tables, outlines and lists are read through `AXVisibleRows` and `AXVisibleChildren`: a 10,000-row table costs what its visible rows cost.
- **Closed menus are not walked.** The menu bar shows its titles; a menu's items are read when it is open.
- **Elements are kept.** The driver keeps the element behind each path from the last read, so an action does not walk the tree again.
- **Apps are listed in parallel**, with a short time limit each, so one hung app does not hold up the rest.
- **Presses do not wait for modal windows.** A press that opens a dialog or menu does not return until it closes. The driver waits 250 ms and then says the press was delivered.
- **Settling follows the app.** `AXObserver` notifications give the quiet time (70 ms). Then, and also for an app that says nothing, one round trip to its main thread: a busy app is silent too. A chosen menu item is waited for until its menu has closed.
- **Typing goes in chunks** of up to 20 characters per event, not a key press for each letter.

## 4. Accurate

- **The element is checked before each action.** Its role and name are read again and must match what the model saw. An app that rebuilt its window is read again, and the element is used only if the same place, or exactly one place, matches. Otherwise the action fails with "Look again".
- **Results are read back.** `set` replaces the text through the cursor, as typing does, then with real keys, and writes the value directly only when neither works. In a web page it is the other way round, and nothing is written until the app says the keyboard is in that field: Safari writes at the page's own cursor, so text once landed in the field used before. SwiftUI fields showed why: a value written directly appears on the screen and the app never hears of it. The field is read back each time. `toggle` and `select` check that the state changed.
- **Clicks by position are the last resort**, used when an element has no press action. The app is brought forward, and the driver asks macOS which element is at that point. If it is not the target, or something covers it, there is no click.
- **Keys go to the right app.** The app is made frontmost before keys are sent, and nothing is sent if that fails. Shortcuts follow the user's keyboard layout.
- **Unnamed fields get their label.** A text field without a name takes the text beside or above it, as a person would read it.
- **Browsers and Electron apps** build their tree only when asked, and only after the page has loaded. The driver asks, waits for the page in front to have content (not one of the browser's own small web panels), and undoes it when it stops.

## 5. Safe

Everything in Phase 8 §10 holds. On macOS:
- **Permissions are the user's.** Accessibility is needed to do anything, Screen Recording only for pictures, Microphone only for voice. macOS gives them to the terminal Fry runs in. Fry opens the system's own prompt and says where the switch is; it never changes the setting.
- **Takeover.** Events the driver sends carry a mark, and an event tap sees everything else, so the user's own mouse or keyboard is recognised exactly rather than by timing.
- **Passwords.** Secure fields are never read or set, and no text is typed while one has the focus.
- **Blackout by bundle id** as well as by name, since app names are translated: Passwords, Keychain Access and common password managers.
- **Mac gates.** Command-Delete in a list or the Finder (it moves files to the Trash), and the keys that send in Mail, Messages and chat apps.

Two rules change on both systems:
- **Taking over counts only while Fry is working.** Pressing a key to answer an approval, or to type the next request, is not taking over.
- **Taking over is watched from the start**, not from the first simulated key press.

## 6. The protocol on macOS

Phase 8 §8, with these additions. The Linux helper ignores them.

| Method | Addition |
|---|---|
| `hello` | `platform: "macos"`, `permissions: {accessibility, screen}`, `shell: "macos"` |
| `permissions` | `{prompt}` → the same two values, and `host`, the program macOS gives them to |
| `apps` | `id`, the bundle id |
| `keys`, `pointer`, `frame` | `app`, so the right app is in front and the right screen is captured |
| `act` `set` | `text` when the app changed what was written |

## 7. One-line install

```bash
curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh
```

- **Node is not a prerequisite.** Without Node 24.11 or later, the installer downloads the official build from nodejs.org, checks it against the published checksum, and keeps it in Fry's own folder. The system's Node is not touched.
- **`fry` is a small launcher**, not a link to a script that runs whatever `node` comes first: a project pinned to an older Node does not break it.
- **PATH.** The installer adds one marked line to the user's shell settings (zsh, bash or fish) when needed, says so, and prints the line to use at once. `FRY_NO_MODIFY_PATH=1` leaves the files alone.
- **Uninstall** is one command too, and keeps settings and sessions.
- **Systems.** macOS 13.5+ on Apple silicon and Intel; Linux with glibc on x64 and arm64; Windows through WSL. Anything else gets a clear message.

It works for others only once the repository is public and has a release (§10).

## 8. Checks

- **Here (Linux):** the TypeScript side against the in-memory helper with macOS answers; the installer against local files, with and without Node.
- **On a hosted Mac:** the driver compiles for both processors; an AppKit and a SwiftUI test app are filled in and sent; stale elements, covered elements, password fields, takeover, the keyboard layout, marks and approvals; TextEdit, Calculator, Finder and System Settings are read and timed; Fry's own test suite; the installer runs on a Mac without Node.
- **By hand, on a real Mac:** permissions from a normal terminal, the microphone, a second screen, and a real model on real work.

## 9. Results

On a GitHub-hosted Apple silicon Mac (macOS 15), through the whole driver and controller:

| What | Time |
|---|---|
| Read a window with 60 controls and a 10,000-row table | 35–75 ms |
| Read Calculator / TextEdit / Finder / System Settings | 54 / 24 / 53 / 317 ms |
| Write a text field, checked | 28 ms |
| Press a button (macOS animates it for 100 ms) | 102 ms |
| Press one that opens a dialog | 263 ms |
| Type 60 characters with real keys | 82 ms |
| Picture of the screen | 50–125 ms; the first one 0.3 s |
| Four checked steps with marks shown | 1.0 s |
| 7 × 6 in Calculator, four presses, no marks | 0.5 s |
| First look at a page in Safari / Chrome | 44 ms / 2.1 s (once: Chrome builds its tree when asked) |
| Fill in and save a web form, four checked steps, Safari / Chrome | 1.1 / 1.0 s |

The one-line install takes about 4 s there, Node.js included, and passes on Apple silicon, Intel, and Linux x64 and arm64.

Found on the way:
- The release tarball had ripgrep for Linux x64 only, so Fry's search would not have worked on any other system. It now has all four, and packaging fails without them.
- `main`'s CI had failed since Phase 6. A checkpoint test took a folder's own size on disk (4 KB on ext4, 0 in memory) for the size of a file. Fixed.
- macOS's own rsync cannot read Fry's filter rules, so ssh mode needs the usual one there; `fry doctor` says so.
- A file attached through a link was not known as read.
- Two drivers at once stop each other's pictures on macOS. Fry has one live session at a time; the error says so if a second one runs.
- Private GNOME sessions fail to start when the user's programs have used up `fs.inotify.max_user_instances` (128 by default). Fry now says that instead of "did not start".

Not checked: the permission prompts from a person's own terminal, a real microphone, more than one screen, Electron apps, and a model driving a Mac. Chrome was tried as Chrome for Testing: on GitHub's Macs, Chrome itself waits for a person to allow its first start.

## 10. Publishing

1. Check the full git history for secrets.
2. The user makes the repository public.
3. Merge, tag `v0.1.0`; the release workflow builds the Mac driver, packs the tarball, tests an install from it and publishes.
