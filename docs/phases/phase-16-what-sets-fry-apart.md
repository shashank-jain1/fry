# Phase 16 — What sets Fry apart

**Status:** the three main ones, "explain this screen" and the honest numbers are built, 23 Dec 2026, released in 0.5.0. The rest (16b) is built too: §8, with what was not tried.

**The question:** Claude Code, Codex and others have bigger teams and their own models. What can Fry be the best at?

**Not** "the smartest". With the same model, harnesses solve about the same number of tasks ([next.md](next.md)). Fry can win on what surrounds the model: **trust, control, and one helper for the whole computer.**

We have not checked every other tool for each idea below, so none of them is called "the first".

---

## 1. The three to be known for

### A. It proves its work

*"Done" from Fry means something.*

- The line under each reply: what was checked, and what was not (Phase 12 §5).
- `/receipt` opens the whole of it: the request, files, commands with their results, assumptions, questions, cost. Written by code from the log.
- `fry export --receipt` makes a page or text for a pull request.
- The same for the computer: "the invoice is in Drafts, not sent" comes from looking, not from hoping.

**Why us:** the log already has every event. **Needs:** Phase 12.

### B. It fixes the code, then uses the app

*One helper that writes the change, opens the real app, clicks through it, and shows you.*

- Coding agents mostly stop at tests. Fry can already drive desktop apps, on three systems.
- `/try <what>`: Fry starts your app, uses it like a person, and reports with pictures. Works for web pages (Phase 13 `page`) and for desktop apps (live control).
- A bug report in words becomes: see it happen, write the failing test, fix it, see it gone.

**Why us:** both halves exist here. **Needs:** Phases 12, 13, 15. **First step, small:** a skill that joins `/live` with a coding session on this project's own test window.

### C. It learns your routines, and you can read them

*Show it once, then just ask.*

- Routines from Phase 15, as plain files. They run without a model, so they are free, quick and work offline.
- Shared as files. A routine from someone else is shown in words and needs your OK before its first run, like a project you do not trust yet.

**Why us:** checks and gates are in code already, so a replay is safe to stop and hand over. **Needs:** Phase 15.

## 2. Strong additions

| Idea | What you get | Needs | Size |
|---|---|---|---|
| **Assumptions list** | Every guess it made, in one place. Change one, and it reworks what depended on it | 11 | Medium |
| **Night shift** | A list of tasks and a money limit. Each in its own copy, nothing merged. In the morning: a report with receipts, one yes or no each | 12, 14 | Medium |
| **Hand over between places** | Start at the desk, "send this to my phone", approve on the bus, go on by voice | 11 | Medium |
| **Your taste, written down** | From the edits you change or refuse, it proposes one rule at a time for `AGENTS.md` | 12 | Medium |
| **Mix your plans** | Claude thinks, a cheap or local model searches, a third reviews | 14 | Small after 14 |
| **Offline mode** | One switch: only local models, speech and search. Fry shows that nothing left the computer | 13 | Medium; quality depends on the local model |
| **Honest numbers** | Our own results published, with cost, spread and what failed | 12 | Small |
| **Explain this screen** | "What does this error mean?" looks at the window in front and answers | 15 | Small |

## 3. What we should not build

| | Why not |
|---|---|
| Teams of many agents talking to each other | Costly, hard to follow, no proof that it helps |
| Merging or sending without you | It breaks the one thing we want to be known for |
| Searching code by embeddings | The eleven harnesses in one source study all do without it |
| A marketplace | Files in a Git repository do the same, with less to guard |
| More chat platforms now | Telegram has not been tried by many yet |
| Our own model | Not our strength |

## 4. Recommendation

1. **Phase 11 first.** You feel it every day, and it works with your present setup.
2. **Phase 12, steps 1 and 2:** the hard tasks and the proof line. From then on every idea can be tested.
3. **Phase 13 §2 and Phase 14** next, as they give Claude Code the rest of Fry.
4. **Phase 15** after you have used Hey Fry with your own voice.
5. From this list: **A** comes with Phase 12, **B**'s first step can follow right after, **C** with Phase 15.

## 5. How we know it worked

- You use Fry for a week for real work, and count how often you had to correct it, how often "done" was wrong, and how often you went back to another tool.
- Someone who did not build it installs it and finishes a task without help.
- Then, and only then, more features.

## 6. What was built

### A. The receipt

- `/receipt` now covers all of the last piece of work: what you asked, files, checks, **what was done in apps and what was seen there afterwards**, what Fry assumed, what you decided, how often you allowed or refused, and model, time and cost. `/receipt all` covers the session.
- `fry export --receipt` writes it for a pull request. What was typed into apps, your answers, your requests, the model and the cost stay out of that one.
- Code writes it from the log. The model's own words are not used.
- With several turns, a check is marked as old as soon as a later turn changed code, but not when only documents changed.

**Limit:** a routine you start yourself with `/routine` runs without the model, so it is in `fry live log` and not in the receipt.

### B. `/try`

`/try [what]` starts the project's app, uses it as a person would, and reports. With "and fix it", it sees the fault first, fixes it, and does the same steps again.

| The project makes | How Fry uses it |
|---|---|
| A web page | The `page` tool (Phase 13) |
| A command-line program | The shell |
| A desktop app, on Linux with GNOME | **A private desktop** that nobody sees, with an empty home folder. It is gone when the turn ends |
| A desktop app, on a Mac or Windows | Your own desktop: start the app, `/live <its name>`, then `/try` |

Starting the app is asked about like any shell command. `--app` says that it is a desktop app when Fry does not see it.

**Tried for real** (haiku, a small tip calculator with a rounding fault built in, one run each, no shell):

| Asked | What happened | Time | Cost |
|---|---|---|---|
| `/try splitting a bill of 45.50 between 4 people` | Found the fault (12.50 instead of 12.51), and that nought people and empty fields fail without a word. Changed no file | 28 s | $0.0035 |
| `/try … gives a wrong share, fix it` | Saw 12.50, wrote a test, fixed one line, started the app again, saw 12.51. It said that it could not run the test, as it had no shell | 35 s | $0.0057 |

### C. Routines

Built in [Phase 15](phase-15-live-2.md) §7. A routine file from someone else does nothing until you have read it in words and allowed it: `/routine ok <name>`. If the file changes, it is asked about again.

### The small ones

- **Explain this screen.** Ask Hey Fry "what does this error mean?" and the window in front goes along with the question, so the model can answer at once instead of looking first. Apps that are closed to Fry stay closed. Tested with a stand-in for the app, not yet with a real voice.
- **Honest numbers:** [our results](../user/numbers.md), with what failed.
- **Mix your plans** came with Phase 14 (`helpers.models`).

## 7. Tests

`receipt.test.ts` (what a receipt says and leaves out), and new parts in `live.test.ts` and `assistant.test.ts` for `/try`, routines and questions about the screen. For §8: `offline`, `night`, `handover`, `taste`, `try-report` and parts of `questions` and `gateway`.

## 8. The rest (16b), built 23 Dec 2026

### Assumptions list

`/change` lists every guess of the session that still stands, with what followed from it: files changed, commands run, later guesses. `/change 2` shows one, `/change 2 Postgres` disagrees with it. Fry then gets the list of what to go through again. It is the log that knows, not the model.

### Pictures from `/try`

While it tries an app or a page, the model can keep a picture with a caption (`try_picture`). Code takes the picture at that moment. At the end there is one page with the report and the pictures in Fry's data folder, `tries/`. It loads nothing from elsewhere and has no scripts. At most 20 pictures.

### Offline mode

`fry --offline`, or `"offline": true`. Two layers:

1. **What needs the internet is not offered:** cloud models, agents, MCP servers, web pages, web search (unless your own SearXNG runs here), Gemini Live, updates, the gateway.
2. **Fry's own process refuses every connection that does not end on this computer,** whoever asks for it. A mistake in the first layer sends nothing, and `/offline` lists what tried.

Commands run in the sandbox without a network on Linux. On a Mac and Windows Fry cannot keep a command off the network, so each one that does more than read is asked about, whatever the mode.

**Not covered,** and `/offline` says so: apps Fry uses for you, such as your browser, and your own hooks.

### Night shift

`fry night tasks.md --budget 5`: one task per line of a list. Each runs in its own copy of the project (Phase 14), and nothing is brought in.

- The money is shared: what one task leaves over goes to the next. `--hours 6` ends it by time.
- Nobody is there, so what would be asked is refused, and the report says how often.
- The project's checks run on each result. One that failed before the work does not count against it.
- In the morning `fry night` (or `/night`, also on your phone) shows the report: `show 2`, `yes 2`, `no 2`. A yes writes the work into your folder, uncommitted.
- Two tasks that changed the same place: the second is not forced in. `fry night go` gives the model both versions and lets it fit its work in. `go` also continues what was stopped.

**Tried for real** (haiku, a project of two files, three tasks at once): 2 done with tests, 1 question answered, in under a minute for $0.01. The two changes clashed, which is why fitting in was added; that part is tested with a scripted model only.

### Hand over between places

One session, open in one place at a time: the terminal, the browser, your phone, or Hey Fry.

- `/phone` sends it to your phone. `/here`, in the terminal and in the chat, brings it back; `fry here` does it from any folder. In the browser it is "Take over". By voice: *"send this to my phone"*, *"continue what I was doing"*.
- If it was at work, it stops, moves and goes on there. A question it had open is asked again in the new place.
- The places are separate programs. They leave each other notes in Fry's data folder, and the lease from Phase 7 decides who has the session.
- On the phone the chat's own permission mode holds, not the terminal's.

### Your taste, written down

Fry notes what you change in code it wrote and which edits you refuse, with your words. The notes stay on this computer, and no model sees them until you type `/taste`. Then it proposes **one** rule, from at least two corrections or one that you explained. `/taste yes` adds it to `AGENTS.md`, `/taste no` drops it for good. After every three corrections Fry says once that there is something to propose. `"taste": false` turns it off.

**Tried for real** (haiku): after two arrow functions were turned into commented `function` declarations by hand, it proposed exactly that.

### What is not there

- **A private desktop on Mac and Windows.** Neither has one that a program can simply start.
- §5 has not happened: a week of your real use, and a person who did not build it.
- **Not tried:** the hand over with a real phone or a real voice; offline mode with a real local model, as none is installed here; a night of many hours; any of it on a Mac or Windows.
