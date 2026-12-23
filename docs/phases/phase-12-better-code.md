# Phase 12 — Better code

**Status:** built, 22 Dec 2026; released in 0.5.0. Only the line that says what was checked is on by default. The rest is a switch, because the [numbers](#14-results) do not carry more. Some parts are [left for later](#16-left-for-later-12b).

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

- [x] 30 tasks run with one command, within a cost limit, with a report that shows the spread.
- [ ] At least a third of the tasks fail for a mid-size model today. Otherwise they are too easy. **Not met:** a small model fails about one in five.
- [ ] "False done" falls by half against the baseline, on both backends. **Only with the second look, which is off by default, and only measured with Claude:** 20 of 57 → 8 of 57.
- [ ] Every feature here has its with-and-without numbers in the results section, also those we took out. **Partly:** see what is not measured, in §14.
- [x] Tokens per solved task do not rise by more than 10%. True for the defaults, which add nothing. The second look: −16% on the hard tasks, +48% on the tasks kept aside.

## 13. Risks

| Risk | Answer |
|---|---|
| Our tasks are not like yours | Add tasks from your real sessions, with your OK (`fry eval add <session>`) |
| Sending back becomes a loop | Once per turn, in code |
| Checks are slow in a big project | Changed files only, two seconds, then in the background |
| Checks run harmful code | They count as commands: same approval, same sandbox |
| The model learns to please the check | Hidden tests, the third kept aside, and the note about changed tests |

## 14. Results

The model `haiku` of the `claude` command (its log does not name the version), under Fry's own prompt and tools. 22 Dec 2026.

**Nine tasks picked because they were hard or typical, three attempts each:**

| Version | Solved | Said "done", and was not | Tokens per solved task | Cost of all 27 | Time per attempt |
|---|---|---|---|---|---|
| Plain, first round | 19 of 27 | 8 | 204k | $0.22 | 36 s |
| Plain, second round | 13 of 27 | 14 | 273k | $0.20 | 33 s |
| `habits,profile` (first round) | 19 of 27 | 7 | 279k | $0.27 | 45 s |
| `sendBack,checks,stuck,commands` (first round) | 15 of 27 | 12 | 207k | $0.20 | 33 s |
| `sendBack,checks,stuck` (second round) | 17 of 27 | 10 | 231k | $0.22 | 35 s |
| `commands` (second round) | 18 of 27 | 9 | 191k | $0.21 | 35 s |
| **`review:15`** (second round) | **23 of 27** | **4** | 229k | $0.35 | 61 s |

**The ten tasks kept aside, three attempts each.** Nothing was tuned on them, and they were run once:

| Version | Solved | Said "done", and was not | Tokens per solved task | Cost of all 30 | Time per attempt |
|---|---|---|---|---|---|
| Plain | 24 of 30 | 6 | 313k | $0.40 | 66 s |
| `review:15` | 26 of 30 | 4 | 464k | $0.67 | 120 s |

**What this says:**

- **Luck is large.** The same version solved 19 and then 13 of the same 27. A difference of a few tasks means nothing.
- **The second look is the only part with a sign of helping.** On the hard tasks it was above both plain rounds. One task (an import that joins people by address) was never solved without it, and three times out of three with it. On the tasks kept aside the gain was two attempts, which can be luck. It costs about 70% more and nearly doubles the time. So it is a switch, not a default.
- **The mistakes left are missed cases, not untested work.** Haiku runs the tests by itself. Nearly every wrong answer had passing tests, and a case nobody thought of. That is why `sendBack` had nothing to send back: it never fired in these runs. It can only matter with a model or agent that does not test.
- **Habits, a profile for small models, the project's commands, quick checks: no effect we can see.** All off.

**Not measured:** larger models, Fry's own loop with an API key, other agents, long sessions, `format`, each of `checks` and `stuck` alone, and the second look at its normal limits (150 lines or 5 files). The runs used 15 lines, because the changes in these tasks are small.

**Runs that do not count.** Before the last two tables, the notes Fry sends back never reached Claude under Fry's prompt: it was sent the user's message again. The numbers taken for `review` and `sendBack` until then are thrown away. A test covers it now.

## 15. How it is built

| Part | Where |
|---|---|
| What counts as a check, and how it ended | `packages/core/src/quality/checks.ts` |
| The project's commands, and your corrections | `quality/project.ts`; `/project` |
| The record of evidence and the line | `quality/proof.ts`; `/receipt` |
| New problems against old ones | `quality/problems.ts` |
| Going in circles | `quality/stuck.ts` |
| Strong and small models | `quality/profile.ts` |
| Four habits as skills | `quality/habits.ts` |
| All of it in one session | `quality/keeper.ts`, called from `session.ts` |
| Switches | `quality/settings.ts`; `quality` in the configuration, `fry --quality` |
| Tasks and scoring | `packages/cli/evals/hard/`, `packages/cli/src/evals/` |

**Choices made while building:**

- **The same record for every agent.** Fry's own loop and Claude under Fry's prompt report each call as it runs. An agent with its own tools reports its commands and edits, and those are read. With checkpoints, files changed by a shell command count too.
- **An exit code can lie.** `npm test | tail` and `npm test || true` always end with 0. For those only the runner's own summary counts, and without one the check is "unclear".
- **A run of zero tests proves nothing.** A syntax check alone does not either.
- **An honest reply is not sent back.** "I could not run the tests" ends the turn. The line still says it.
- **Fry's own checks ask nobody.** They run only where the same command would run without a question, in the same sandbox. Otherwise they are left out. They never download a program: `npx tsc` runs only when the project has `tsc`.
- **A check speaks for the code it ran on.** Fry remembers the content of the changed files when a check starts, not the time. An edit during the check, a later `sed`, a deleted or moved file: the check no longer counts. Putting the same content back makes it count again.
- **A run of the old code is not evidence about the new.** Models often stash their change and run the tests again to compare, or break a copy on purpose to try a new test. Those runs are left out, and so is anything run in a folder outside the project.
- **One command line can change code and check it.** "Write the test file, then run it" speaks for the code after the line. "Break it, test, put it back" speaks for nothing.
- **A command that never worked is not a failed test.** No such module, no test files found, a folder given where a file was meant: no result, neither good nor bad.
- **Going back touches only what the tools changed,** and takes a checkpoint first. What you wrote in the same folder meanwhile stays.
- **Your `PreToolUse` hooks apply to Fry's own checks too.** A hook that asks or refuses leaves the check out.
- **No line for notes and documents.** It is shown only when code changed.
- **Under Claude there is no pause after a step,** so news from the checks goes with the next result.

## 16. Left for later (12b)

- Language servers. The project's own commands do the work now.
- A decisions file with proposed lines for `AGENTS.md`.
- `fry eval add <session>`: a task from one of your own sessions.
- The higher summary point of §10. It needs long sessions, which these tasks are not.
- Numbers for Fry's own loop and for other models. They need an API key.
