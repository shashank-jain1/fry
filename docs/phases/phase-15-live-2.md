# Phase 15 — Fry Live 2: quicker, surer, and it learns

**Status:** built 23 Dec 2026, released in 0.5.0. Measured on Linux only. Results in §13, the rest (15b) in §15, with what was not tried.

**Goal:** a task on the computer takes fewer steps, recovers when something goes wrong, can be corrected by voice in the middle, and the second time needs almost no thinking.

**Depends on:** Phases 8, 9, 10; Phase 11 (messages while it works, questions).

**Before it starts:** try a real microphone and a real Mac and Windows PC with a real model. Everything so far used recordings and a scripted model there. What that shows comes first.

---

## 1. Today

**Good already:** it reads the app's own controls instead of pictures, acts in batches of up to 20 with checks in between, reports only what changed, refuses to click when the target is gone or covered, stops when you touch the mouse, and asks before anything risky. Drivers on three systems.

| Gap | Effect |
|---|---|
| It mostly goes through the window, also where a command would do | More steps, more chances to fail |
| Each task starts from nothing | The tenth "send the weekly report" costs as much as the first |
| No drag, hover, menu path or file dialog step | Some tasks are clumsy or impossible |
| No measure of success on real tasks | We know the speed, not how often it works |
| With Claude Code, "no, the other one" said in the middle waits for the end | The correction comes too late |
| When a task ends, the model's word is all there is | "Done" may be wrong |

### Done ahead of this phase (22 Dec 2026)

The user tried it on their own Mac: `fry hey talk` worked, its name did not wake it, and it asked about everything. What was built from that, on branch `phase-11`:

| Found | Built |
|---|---|
| Speech to text does not know the word "Fry" | A second look with a hint, only when the first finds no name; `fry hey test` shows what is heard |
| With Claude as the model it asked before every step. **Cause:** the call was looked up in the log, where it only arrives after it ran, so nothing was known about it and everything unknown is asked | `Session.approvalArgs`: the call itself |
| Too many questions besides that | Four levels, chosen in setup; a list of harmless commands; edits to the user's own files |
| No choice of voice, name or freedom | `fry hey setup` asks, with each voice played |
| A plain orb, and "Thinking…" | Light around the whole screen; the words it understood instead of what it is doing |
| Slow to begin | The model starts with the assistant, not with the first request; each sentence is said as soon as it is written; several quick commands in one sentence; 450 ms of silence end a sentence, not 600 |

Measured with real Claude and stand-ins for voice and apps (one run each): quick commands begin after 6 ms. An answer begins after 1.0 s (Haiku) and 1.3 s (Sonnet). Making a file, changing it and counting files take 2.1 to 2.9 s to the end, with no question; "Manual" asks for each change.

**Tested on GitHub's Macs and Windows machines:** the light in each state (about 30 pictures a second on Windows), the whole way from "Hey Fry" to a sent form with recorded speech, and the name with 7 of the Mac's voices, all of which woke it. **Not tested yet:** a person's own Mac or PC with a real microphone, the setup there, and the light on a real GNOME desktop.

---

## 2. Measure first

**24 tasks**, 8 for each system, in apps every computer has: a file moved and renamed, a form filled from a text, a setting changed, a table from a web page put into a sheet, a draft written but not sent.

- Each has a check in code: the file, the setting, the draft.
- Three attempts. Measured: solved, model calls, seconds, wrong actions, questions, gates asked rightly and wrongly.
- They run on GitHub's Macs and Windows machines, and on Linux in a private session.
- A real model costs money, so these runs are started by hand, with a limit.

## 3. The best route for each job

Three routes, tried in this order:

| Route | Good for | Examples |
|---|---|---|
| **Command** | Files, settings, apps with a script interface | Shell; AppleScript and Shortcuts on the Mac; PowerShell on Windows; D-Bus on Linux |
| **Controls** | Open documents, forms, anything on screen | `live_look`, `live_act`, as now |
| **Picture** | Games, drawings, apps that show no controls | `pixels`, `click_at`, always asked |

- **The rule for the model:** *where does the thing live? In a file: command. In an open window: controls. If one route misses twice, change the route.* One study found a short guide like this did much of the work.
- **App cards:** a few lines per app, loaded when it is used: which route works, its shortcuts, its traps. Fry ships about 15. It may propose additions from what it learned, which you approve.
- **Safety:** a script can send or delete as well as a button can. AppleScript, PowerShell and D-Bus calls are commands, so they are asked about, except for a short list in code of calls that only read or play music.

## 4. More steps in a batch

| New | What it does |
|---|---|
| `menu: "File > Export > PDF"` | Opens and picks, level by level |
| `file: "~/report.pdf"` | Fills the open or save dialog of the system |
| `drag`, `hover` | On elements, not on coordinates |
| `find: { role?, name }` | Finds an element that was not in the last look, such as in a dialog that just opened |
| `wait_for: { appears \| gone, up to 30 s }` | For a download or a slow page |
| `each: { rows: "e20", do: [...] }` | The same steps for every row, up to 50 |
| `if: { appears }, do: [...]` | "If it asks about cookies, decline" |

**Gates hold inside all of these.** With `find`, `each` and `if`, the target is only known while it runs, so the gate is checked again at that moment, and the batch stops there to ask.

## 5. Look less, know more

- `live_look { find: "Save" }` returns only matches with their surroundings, for apps with thousands of controls.
- After a batch: what changed, as now, and also **what now has the focus and which dialog is open**, since that is the usual next question.
- One model call for look, act and check together where possible. In one study the model's thinking took over half of the time, and clicks under 2%.

## 6. Recover

1. **Loops:** the same screen after three different actions, or the same action twice without change, stops the batch: *this does not work; try another route.*
2. **Surprises:** a dialog that nobody expected is shown to the model first, before any other step.
3. **Check at the end:** before "done", Fry looks once more or checks the file, and says what it saw: *the draft is in Drafts, not sent.*
4. **A journal:** every action with time, app, element, and the value before and after. `fry live log` shows it. Passwords and hidden apps are never in it. It stays on this computer and is deleted after 30 days.
5. **Undo what can be undone:** `/undo` for live offers the last batch if every step has a way back: text put back, a switch turned back, a file moved back. Otherwise it says which step has none.

## 7. Routines: the second time is quick

**After a task went well,** Fry offers once: *"Shall I remember how to do that?"* A routine is a file you can read:

```yaml
name: weekly-report
say: ["send the weekly report", "weekly report"]
needs: { to: text }
steps:
  - app: Files
    do: …
    expect: …
```

- It runs **without a model** as long as every check holds. At the first that fails, the model takes over from there, and may propose a correction.
- Elements are found by role, name and place, not by number.
- **Gates stay.** A routine asks before sending each time. Saving it never counts as a yes.
- They run by voice, by a schedule, or as a workflow step.

**Show it once:** "Hey Fry, watch me." You do the task, Fry records which controls you used (not a video, no keys in password fields, not in hidden apps), shows the steps in words, and asks which parts change. A red mark is on the screen for as long as it records.

## 8. Voice in the middle

| You say, while it works | What happens |
|---|---|
| "Hey Fry, not that one, the blue one" | The next action waits, the correction goes in now (Phase 11's "now") |
| "Hey Fry, stop" | Stops, as now |
| "Hey Fry, what are you doing?" | One sentence from the journal, no model |
| "Hey Fry, and then close it" | Added as the next step |

- **Which one is it?** A few fixed words are sorted in code. Everything else is a correction while it works, and a new task otherwise.
- **Speaking sooner:** read the first sentence while the rest is still being written.
- **A better voice:** a local neural voice as an option, downloaded only if you ask.
- **Interrupting it:** talking while it speaks makes it silent at once. Needs a test with real loudspeakers, as it may hear itself.
- **Another language:** the wake name works with the English model only. A setting for other languages, with the larger model.

## 9. Permission per app

Today an app is allowed or not. New: **look only**, **use, ask for risky** (as now), **ask for everything**, **never**. Banks and password managers start at "never", and mail at "use, ask for risky". `/live apps` shows and changes it.

## 10. Build order

1. The real try-out by you, and its fixes.
2. The 24 tasks and a baseline.
3. Corrections by voice; the state after a batch; loops and surprises.
4. Routes and app cards. Measure.
5. New steps, with gates while running. Measure.
6. The journal, the check at the end, undo.
7. Routines from success; then "watch me".
8. Voice quality, languages, permission per app.

## 11. Done when

- [ ] At least 80% of the 24 tasks solved on each system, with the numbers in the results. **Linux only:** 14 of 16 attempts (8 tasks, twice each). Mac and Windows have no tasks yet.
- [x] A third fewer calls per task than the baseline: 87 tool calls instead of 147 for the same 16 attempts, 41% fewer. Most of it comes from one task (§13). Counted in tool calls, as Claude's own requests cannot be counted from outside.
- [x] A saved routine runs again without a model call, and falls back well when a button was renamed. The first with a real app; the second with a stand-in for the app.
- [x] A spoken correction changes the next action, also with Claude Code. Tried with real Claude and a real app, typed instead of spoken; the voice part is tested with recorded words.
- [x] No risky step went through without a yes, in all runs together. In these tasks there was one: "Send" in the form. It was asked about every time.
- [ ] A person has used it by voice for a week on their own computer.

## 12. Risks

| Risk | Answer |
|---|---|
| A routine does the wrong thing quickly | A check after every step, gates, and a stop at the first surprise |
| Recording catches something private | Controls only, a visible mark, you read it before it is saved |
| App cards go stale | Each names the version it was tried with; two failures turn a hint off |
| 80% is out of reach on some system | Then we publish the true number and say which kind of task fails |

## 13. Results

`haiku` of the `claude` command, under Fry's prompt, without a shell, in a private GNOME session. 23 Dec 2026. Eight small tasks ([tasks.mjs](../../packages/live/evals/tasks.mjs)), twice each, each checked by code. "Before" is the build of Phase 14 on the same tasks.

| Task | Before: solved, tool calls, seconds | Now |
|---|---|---|
| Fill in a form and send it | 2 of 2 · 3, 4 calls · 6, 10 s | 2 of 2 · 3, 3 · 7, 9 s |
| Export through a menu in a menu | 2 of 2 · 6, 8 · 10, 14 s | 2 of 2 · 6, 10 · 12, 20 s |
| Tick the right rows of a long list | 2 of 2 · 6, 6 · 14, 14 s | 2 of 2 · 3, 7 · 13, 17 s |
| Answer a question that pops up | 2 of 2 · 5, 5 · 8, 8 s | 2 of 2 · 5, 5 · 11, 10 s |
| Wait for something slow | 2 of 2 · 9, 13 · 17, 18 s | 2 of 2 · 10, 11 · 21, 20 s |
| Answer a mail as a draft | **0 of 2** · 6, 4 · 14, 9 s | **0 of 2** · 4, 4 · 7, 12 s |
| Save under a new name in a folder | **0 of 2** · 21, 28 · 43, 66 s | **2 of 2** · 3, 3 · 10, 9 s |
| Change a text file and save it | 2 of 2 · 7, 16 · 14, 26 s | 2 of 2 · 5, 5 · 9, 11 s |
| **All** | **12 of 16 · 147 calls · 292 s · $0.041** | **14 of 16 · 87 calls · 197 s · $0.023** |

**What this says:**

- **The gain is in the file dialog.** Without that one task it is 98 calls before and 81 now, and 183 seconds before and 178 now: little, and it can be luck. The other five that worked before work as before, some a little slower.
- **The mail draft fails on both.** Haiku leaves the "To" field empty. Fry now says after the batch that the field is empty; haiku saves the draft anyway. There is no rule for this one test: that would make the number better, not Fry.
- **An export was done twice** in one of the runs before the last fix: the app showed nothing after the first, so the model pressed again. The code now refuses the same press once when nothing was seen to happen, and says so.
- Two attempts each say little about a single task.

**A routine, with a real app and real Claude:** the export took the model 13 and 19 s in two runs. Saved with `/routine save`, the same thing took 0.2 s for one step and 1.0 s for five, with no model call.

**A correction, with a real app and real Claude:** "change my display name to Ada", and while it worked, "the name is Grace, not Ada". Grace was saved, 10 s after the correction. Nothing was started again.

**Tests:** 1,621 passed, none failed, 76 skipped (the ones that need a desktop, another system or a key). With the desktop: 8 of 9 in the private session, and both voice tests with recorded speech. The ninth, the moving orb, runs out of time here: this computer has no file watchers left, and the stand-in used for that seems to be the cause.

### Found on the way

- **The light did not work on GNOME 51.** The overlay used a part of GNOME that is gone there. It has its own drawing now. Needs `fry live --install-overlay` and a new login.
- The save dialog on GNOME belongs to another program (Files), and its name field turns into a button when the folder changes. So the name goes in first, then the folder.
- Rows without a name were invisible to the model.
- **A private desktop left a small program behind** when an app in it opened a file dialog: GNOME's search for other computers, which the system lets nobody else stop. It is turned off there now, and a test checks that nothing keeps running.

## 14. How it is built

| Part | Where |
|---|---|
| The new steps, finding by name, gates by name | [steps.ts](../../packages/live/src/steps.ts) |
| Running them; the gate at the moment of the step; loops, surprises, undo, what is left empty | [controller.ts](../../packages/live/src/controller.ts) |
| App cards: 15 in Fry, yours in `~/.config/fry/cards/` | [cards.ts](../../packages/live/src/cards.ts) |
| Journal, permission per app | [journal.ts](../../packages/live/src/journal.ts), [access.ts](../../packages/live/src/access.ts) |
| Routines: the file, running, filling in, hearing them | [routines.ts](../../packages/live/src/routines.ts), [routine-command.ts](../../packages/cli/src/routine-command.ts) |
| Said while it works | [assistant.ts](../../packages/cli/src/assistant/assistant.ts) |
| The tasks and the app they run in | [evals/](../../packages/live/evals/) |

**Where the code differs from the plan:**

| Plan | Built | Why |
|---|---|---|
| `each: { rows, do }`, `if: { appears }, do` | `do: "each"`, with `where` to choose rows, and `do: "if"`, both with `steps` | One shape for every step |
| A failed routine may propose a correction | It hands over to the model; saving again replaces it | The model's way is not always the better one |
| Undo gives back the whole batch or nothing | It gives back what it can, and names what it could not | More useful after a half-done batch |
| Offer after the first success | On the second time, and only for three steps or more | "Quiet unless needed" |
| Two failures turn a hint in a card off | Not built | No failure was traced to a card yet |
| An app card names the version it was tried with | It does not | They were not tried on every version |

## 15. The rest (15b), built 23 Dec 2026

### Dragging and pointing

`live_act` has two more steps: `drag` (from one control or place to another) and `hover` (point at something without pressing). Both were tried on a small board with haiku: a card dragged to another list, and a number that shows only while the mouse points at it. Dropping onto something risky is asked about like pressing it.

### "Watch me"

You do it once, Fry writes it down as a routine. `/watch the weekly report` in the terminal or the browser, *"watch me do the weekly report"* by voice, then *"done"*, or the Done button in the bar.

- **It watches only while the bar is red** and says "watching you". It works in the app in front.
- **What it keeps:** which control was pressed, by its name, and what a field held at the end. Never single keys, never a password field, never a hidden app.
- **It shows the routine in words** before it is saved. What it could not name for sure is listed, not guessed.
- Where each system reports a press: on GNOME through the overlay (version 5), on a Mac through the event tap, on Windows through the mouse hook.

**Tried for real** in the private session, with a second program as the user: a form with a dialog, check boxes in a list, a note, and a menu three levels deep. Each was replayed without a model in 0.2 to 1.5 s.

### Routines without you

`fry cron add "every friday at 16:00" --routine weekly-report` and a workflow step `routine: weekly-report`. No model. A risky step is asked about where the job reports to; with nobody there it is refused.

### Voice

| | |
|---|---|
| Other languages | Spanish, French, German, Italian, Portuguese, Hindi: hearing, yes and no, "stop", "bye", and Fry's own sentences. `fry hey language es`. Quick commands stay English; the model does the rest |
| A natural voice | Piper, on this computer. `fry hey voice` prints the two commands that install it. Fry never downloads it by itself |
| Loudspeakers | `fry hey speakers` says three sentences and checks that Fry does not take its own voice for yours, and that it hears you over it |
| Gemini Live | Fry offers to remember a repeated task there too, a bare "yes" is enough, and a question that can wait is no longer lost when the model ends its turn. Tested with a pretend Gemini only |

**Found by the Mac test machine:** when the answer to one question came while the user had begun the next sentence, Fry closed the microphone for its answer and lost part of that sentence. It now waits until the user has finished, or 2.5 s when it is not known whether the talk is for Fry.

### Tasks for Mac and Windows

Eight for each in `packages/live/evals/tasks-computer.mjs`, with TextEdit or Notepad, the calculator, a folder and the settings. There is no private session there, so `run.mjs` asks for `--here` first and works on your screen.

### What was not tried

- **No person has used any of this on a Mac or on Windows.** The Swift and C# compile, and the drivers' own tests pass on GitHub's machines. On Windows they include watching a click and a typed field; on a Mac nothing tests "Watch me" yet.
- The eight tasks each for Mac and Windows: their checks are tested, the tasks never ran.
- The natural voice, the other languages and the loudspeaker test with a real microphone and a person.
- **A week of real use by a person.** Nobody can build that.
