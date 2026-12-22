# Phase 16 — What sets Fry apart

**Status:** ideas with a recommendation, 22 Dec 2026. Each gets its own design when it is chosen.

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
