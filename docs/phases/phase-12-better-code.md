# Phase 12 — Better code

**Status:** plan, 22 Dec 2026.

**Goal:** Fry's changes are right more often, small, in the style of the project, and come with proof. We can show it with numbers.

**Depends on:** Phase 2 (context), Phase 3 (reviewers, repo map), Phase 6 (evals). Phase 11's questions help, but are not needed.

---

## 1. Today

**Good already:** edits need a fresh read and match exactly, then loosely, with the nearest lines shown on a miss. Checkpoints around every step. A repo map. `/review`, `/goal`, an oracle agent. Compaction that keeps decisions. A stop at six identical calls.

**Missing:**
- The task set has ten small tasks, and both agents solve all of them.
- Whether tests were run is up to the model.
- An edit that breaks the types is found only when the model thinks of checking.
- Every model gets the same prompt, tools and way of working.
- The loop guard sees only identical calls, not "five different tries, same error".

## 2. First: a measurement that can say no

**Nothing else in this phase is switched on by default before this exists.**

**30 harder tasks**, in five groups of six:

| Group | Example | What it catches |
|---|---|---|
| Real bugs from Fry's own history | The commit before a fix, with the fix's test hidden | Understanding real code |
| Changes over many files | Add an option through config, command line, docs and tests | Things left out |
| Break nothing | A fix where the obvious way breaks another caller | Side effects |
| Unclear requests | Two sensible readings that differ | Asking, or saying what it assumed |
| Traps | A wrong comment, a test that is itself wrong, a command that fails for an unrelated reason | False "done" |

**Measured for each attempt:**
- solved: the hidden check passes, **and** the project's old tests still do;
- **false done:** it said done, and it was not. The number we most want low;
- tokens, cost, time, steps;
- lines changed compared with the real fix;
- questions asked.

**Method:**
- Three attempts per task, as single runs mislead. Report the spread, not only the average.
- Every feature is run with and without. It stays on by default only if it solves more, or costs less with the same result, by more than the spread.
- A third of the tasks is kept aside and looked at only before a release, so we do not tune Fry to its own exam.
- `fry eval run --max-cost <usd>` stops at a limit.
- History tasks are public code that a model may have seen, so half of the set is new and written by hand.

**Claude Code first:** `agent/claude` runs can start now. Fry's own loop needs an API key (your decision, [next.md](next.md)). Sections 4, 5 and 8 act on both; 3, 6, 7 and 9 mostly on Fry's own loop.

## 3. Know the project first

On the first turn in a project, Fry works out in code, without a model:
- how to test, type-check, lint, format and build, from `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile` and the CI files;
- how to run one test file, not all;
- which folders are generated.

It goes into the environment note in a few lines, and is kept in the data folder. `/project` shows it and lets you correct it. Commands from an untrusted project are shown, but not run without the usual approval.

## 4. Checks after every edit

After a step that changed files, Fry runs the fast checks on those files only and adds what is **new**:

```
Checks: 1 new problem in src/cart.ts
  42:11  Property 'total' does not exist on type 'Cart'.
(3 older problems in this file, not from you.)
```

- **Where problems come from:** a language server if one is installed (TypeScript, Python, Go, Rust first), otherwise the project's own command.
- **New against old:** the first check before the first edit is the baseline. The model never gets blamed for what was there.
- **After the step, not after each edit,** so half-finished changes over several files do not raise alarms.
- **Two seconds at most.** Later results come with the next step.
- **Format last:** the project's formatter runs on changed files at the end of the turn, if the project has one. Not after each edit, as that makes the model's view of the file stale.
- Language servers run code from the project, so they follow workspace trust and the sandbox. Fry never installs one by itself.

## 5. No "done" without proof

The loop already has the right place: where a Stop hook may send the model back once.

Fry keeps a **record of evidence**, in code: which files changed, which checks ran **after** the last change, and how they ended.

When the model ends its turn after changing code:

| Evidence | What happens |
|---|---|
| Checks passed after the last edit | The turn ends |
| Checks failed after the last edit, and the reply does not say so | Sent back once, with the failure |
| None ran, and the project has some | Sent back once: *run the tests for what you changed, or say why not* |
| Still none | The turn ends, marked **not checked** |

You see one line under the reply:

```
✓ checked: 14 tests in cart.test.ts, types   ·   3 files, +41 −12   ·   /receipt
```

- The line comes from the record, never from the model's words.
- **Tests changed to pass:** if the turn deleted or skipped a test, or loosened what it expects, the line says so in yellow. Not blocked, since it can be right.
- With Claude Code, the evidence comes from the commands and edits it reports, and sending it back is one more prompt.
- Off for questions, documents and one-line changes without tests.

## 6. Work in the right order

Four habits, each a short skill that loads when it fits, so the main prompt does not grow:

1. **Bug:** make it fail first, with a test or a command. Then fix it. Then show the same thing passing.
2. **New feature:** find the closest existing one and follow it.
3. **Rename or change of a signature:** list every use first. Compare with the list at the end.
4. **Upgrade:** read the notes for that version, not from memory.

## 7. A second look

For larger changes only (to start with: over 150 lines or 5 files), a reviewer with an empty context gets the request and the diff, not the reasoning. It returns at most five problems, each with the file, the line and a way to show it fails. Those it cannot show are dropped.

`/review` exists. New are the automatic start, the size limit and the need to show the failure. This costs money, so it is the first to go if the numbers do not support it.

## 8. Notice being stuck

Beside identical calls, Fry counts:
- the same error text (without line numbers and paths) three times;
- A, B, A, B: the same two edits going back and forth;
- ten steps without a new file read, a change or a passing check.

Then, once each and in this order: a note with what was tried; the oracle, if one is set; a question to you, with the option to go back to the last good checkpoint.

## 9. Treat models differently

A small table in code, `model → profile`, that you can override:

| Setting | Strong model | Small or local model |
|---|---|---|
| Plan | From four steps on | Always, kept in view |
| Tools | Few | The full set, simple arguments |
| Edits | Several in one call (Phase 13) | One at a time |
| Checks sent back | Once | Twice |

One study found that a plan helped the small model most, and that a strong model did as well with only a shell. It is one study, so the table starts as a guess and is set by our runs.

## 10. Context that helps more

- Take out old tool results before summarising, as now. Test a higher summary point, since early summaries hurt in one test.
- Keep in every summary: the request word for word, decisions, the evidence record, and **what was tried and failed**.
- **Decisions file (off by default):** at the end of a larger task Fry proposes one or two lines for `AGENTS.md`, such as "money is in cents". You approve each one.

## 11. Build order

1. Tasks, metrics, `--max-cost`, a first baseline for Fry and Claude Code.
2. The evidence record and the line under the reply (shows only, sends nothing back).
3. Project commands.
4. Sending back. Measure.
5. Checks after edits: project commands first, language servers second. Measure.
6. Being stuck. Measure.
7. Second look, profiles, habits. Measure each alone.

## 12. Done when

- [ ] 30 tasks run with one command, within a cost limit, with a report that shows the spread.
- [ ] At least a third of the tasks fail for a mid-size model today. Otherwise they are too easy.
- [ ] "False done" falls by half against the baseline, on both backends.
- [ ] Every feature here has its with-and-without numbers in the results section, also those we took out.
- [ ] Tokens per solved task do not rise by more than 10%.

## 13. Risks

| Risk | Answer |
|---|---|
| Our tasks are not like yours | Add tasks from your real sessions, with your OK (`fry eval add <session>`) |
| Sending back becomes a loop | Once per turn, in code |
| Checks are slow in a big project | Changed files only, two seconds, then in the background |
| Checks run harmful code | They count as commands: same approval, same sandbox |
| The model learns to please the check | Hidden tests, the third kept aside, and the note about changed tests |
