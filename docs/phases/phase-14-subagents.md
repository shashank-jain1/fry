# Phase 14 — Subagents you can see and steer

**Status:** built 23 Dec 2026, released in 0.5.0. Off by default: `/helpers on` for a session, `"helpers": { "background": true }` for all. Results in §13, what is left in §15.

**Goal:** Fry hands out work that is truly separate, keeps going meanwhile, checks what comes back, and lets you watch, talk to and stop each helper.

**Depends on:** Phase 11 (inbox), Phase 13 §2 (tools for every agent). Uses the worktrees and checks of manager mode (Phase 4).

---

## 1. Today

| | `task` tool | Manager mode (`/delegate`) |
|---|---|---|
| Started by | The model | You |
| Main agent meanwhile | Waits | Is not part of it |
| Can edit | `general`, one at a time, in the same folder | Yes, each in its own worktree |
| Checked | No | Tests and a reviewer, before merging |
| Talk to it | No | No |
| Returns | Its final text, up to 8,000 characters | A report |
| With Claude's models through the sign-in | Available since 22 Dec 2026 | Available |

So the careful one is manual, and the automatic one is not careful. This phase joins them.

## 2. When to hand work out

Helpers are not free. In one test, turning them on cost three times as much and solved no more. So:

| Good reason | Bad reason |
|---|---|
| Search widely, return a short answer | "Research" one file |
| Two or more changes that share no file | Steps that depend on each other |
| A review that must not know the reasoning | A review of three lines |
| A long check while other work goes on | To look thorough |

This goes in the tool's description in two lines. In code: at most **four at once**, and **no helper starts another** (as now). The evals report the share of cost that went to helpers.

## 3. The tools

```ts
task({ description, prompt, agent?, owns?, returns?, wait?: boolean })
task_send({ id, text })
task_stop({ id })
```

- **`wait: false`:** returns an id at once. The end arrives like a finished background job does now: at the next step, or as a new turn if Fry is idle.
- **`wait: true`** (default for `explore`): as today.
- **`owns`:** the files or folders it may change. Two helpers that own the same file cannot run together: the second waits, and the model is told.
- No tool to ask "are you done?", as that invites asking over and over.

### A good brief

Fry refuses a prompt without these, with one line on what is missing: **the goal, what is already known, what not to touch, how to know it is done.** A helper does not see the conversation, unless `fork: true`.

### What comes back

```ts
{ status: "done" | "partly" | "failed" | "stopped",
  summary: string,              // a few sentences
  changes?: { files, diffStat, branch },   // from git, not from the helper
  evidence?: { command, passed }[],        // from Fry's record (Phase 12 §5)
  open?: string[] }
```

The main agent is told that the summary is a claim, and the evidence a fact.

## 4. Each in its own copy

- A helper that edits gets a **worktree**, cut from the current state **including your uncommitted changes** (from the latest checkpoint). Without that, it would work on old code.
- When it ends, Fry runs the checks there. If they pass, the main agent sees the diff and merges it, using manager mode's code. A conflict goes back to the main agent and never overwrites.
- **Your folder changes only at the merge,** which is one checkpoint: one `/undo` takes it back.
- Not a git project, or `isolation: "none"`: the same folder, one at a time, as now.
- Installed packages: linked if the package manager allows it, otherwise the helper is told that they are missing. Fry does not install without asking.
- Ports and databases are still shared. The brief says so, and Fry gives each helper its own `PORT`.

## 5. What you see

```
 Helpers
 ● t1 explore   where prices are rounded          12 s   $0.01   grep "round"
 ● t2 general   add the CSV export      own copy  1 m    $0.06   edit export.ts
 ◐ t3 general   fix the date tests      asks: may I run npm install?
 ✓ t4 reviewer  2 problems found                  40 s   $0.03
```

- Enter opens one: its whole conversation, live. You can type to it, and stop it.
- **Approvals** come to you with the helper's name, as now. The others go on working.
- "Allow for this session" for a helper holds for that helper only, as now.
- In the browser: the task board that exists. In Telegram: `/helpers` (`/agents` already sets agents up). By voice: "how are the others doing?"

## 6. Any model for any helper

Your plan could do the thinking, and a cheap or local model the searching:

```json
"agents": { "explore": { "model": "gemini-flash" }, "reviewer": { "model": "gpt" }, "general": { "model": "agent/claude" } }
```

The roles exist (`models/resolve.ts`). New is that this also holds **when Claude Code is the main agent**, because `task` reaches it through Fry's tool server. `task` starts helpers in Fry, so permissions, sandbox, log and cost are the same for all.

## 7. Limits

- **Money:** a helper gets a share of what is left, a quarter unless you set it. At its limit it stops and returns what it has.
- **Steps:** 40, as now. Then it returns "partly", with what is left.
- **Silence:** no event for five minutes marks it as stuck and tells the main agent.
- **Stopping:** Esc stops the main agent, not the helpers. Esc twice stops all.
- **A crash:** the log has everything. On resuming, unfinished helpers are listed, with "go on" or "drop".

## 8. Not now

- **Teams of agents that write to each other.** Costly, hard to follow, and not shown to help. The inbox of Phase 11 would allow it later.
- **Helpers that start helpers.** One level is enough until a real case says otherwise.

## 9. Build order

1. The result shape and evidence; the brief check.
2. Helpers in the background; the end as an event; `task_stop`.
3. Worktrees from the checkpoint; the merge through manager mode's code.
4. The list, opening one, typing to it (`task_send`).
5. `task` for Claude Code; a model per helper.
6. Resuming, Telegram, voice.

## 10. Tests

- Two helpers change different files at the same time: both are merged, and one `/undo` takes back each.
- Two own the same file: the second waits.
- A helper with failing checks changes nothing in your folder, and its branch stays.
- Your uncommitted change is in the helper's copy.
- A helper asks for approval while the main agent streams.
- Kill Fry with three running, resume: all three are listed.
- A cost limit of a few cents stops one, and the others go on.

## 11. Done when

- [x] You talk to Fry while two helpers work.
- [x] No helper's edit reaches your folder without passing the checks, or your OK. (In `full` mode, which asks for nothing, work whose checks could not prove anything comes in without a question. Work that breaks a check never does.)
- [x] It works with Claude Code as the main agent, with a helper on another model (Haiku as the main agent, a Sonnet helper; no other provider tried, as no key is set).
- [x] On the Phase 12 tasks, helpers are used only where they save time or solve more. If they do neither, `general` helpers in the background stay off by default.

## 12. Risks

| Risk | Answer |
|---|---|
| Cost runs away | Four at once, a share each, shown live |
| Merges that fit in text but not in meaning | The checks run again after each merge, as manager mode does |
| The main agent believes a false report | Evidence from Fry's record, not from the text |
| Your plan's limits with several Claude Code helpers | Count them; default two for agent backends |

## 13. Results

All with `agent/claude/haiku`, on Linux, 23 Dec 2026.

**Work that splits.** A small project, three additions in separate files, each with tests. Half the prompts asked for helpers, half did not mention them; Fry used three either way. Every run ended correct.

| | Runs | Time | Average | Cost |
|---|---|---|---|---|
| Waits for each helper (as before) | 5 | 61, 87, 80, 61, 76 s | 73 s | $0.014 to 0.019 |
| Helpers in the background | 6 | 49, 47, 43, 43, 40, 56 s | 46 s | $0.016 to 0.019 |

Two more background runs are not in the table. In one (77 s) the model asked to wait for each helper, so they ran one after another; the option's description now says that. In the other Fry **locked up**: finished helpers waited for the main agent's next step, while the main agent waited for a helper queued behind them. Fixed, with three tests; the third covers the same fault in a folder without git.

**Ordinary single tasks.** Eight of the hard tasks of Phase 12, one attempt each:

| | Solved | Middle time | Cost per solved task |
|---|---|---|---|
| Background on | 7 of 8 | 42 s | $0.0118 |
| Off | 8 of 8 | 40 s | $0.0109 |

Fry started no helper in any of the 16 attempts, which is right for work that does not split. One attempt each says nothing about the one task that differs (`export-total`, which asks for something unclear).

**Work that breaks a check.** One helper was told to change a function in a way that breaks its test, and not to run tests. Its work stayed out, on its branch. The other helper's came in. The main agent said so correctly, both as Fry's own model and as Claude Code itself.

**The default** stays off: the gain is on work that splits, seen on one small project and one model. A larger measurement can change that.

### Found on the way

- **Any tool that ran longer than 60 seconds failed with Claude as the model,** a long test run or an approval that waited a minute included. Claude Code gives up when no answer begins by then. Fry's tool server now answers at once and sends a sign of life every 10 seconds. A 66-second command works. This is in 0.4.0, so it needs a release.
- `fry -p` with Claude left a small folder in the temp folder after each run (Fry's prompt and the address of a server that was gone). It is removed now.
- A background job that ended during a busy turn was not told to the model until the next message. News now reaches it between two steps.

## 14. How it is built

| Part | Where |
|---|---|
| One helper from start to end: places, waiting, limits, checks, bringing work in, resuming | `core/src/helpers/crew.ts` |
| The copy: snapshot, worktree, linked packages, three-way merge, writing back | `core/src/helpers/copy.ts` |
| What the model and you read | `core/src/helpers/text.ts`, `command.ts` |
| `task`, `task_send`, `task_stop`, the brief check | `core/src/tools/task.ts` |
| Terminal panel, and one helper opened | `tui/src/helpers.ts` |
| Browser panel; chat | `web/src/chat.ts`, `model.ts`; `cli/src/gateway/core.ts` |

**The copy.** Fry records your folder as it is (tracked, changed and new files; not what git ignores, nor new files over 10 MB) as a commit that no branch of yours points to, with an index of its own. A worktree starts from it on `fry/<session>/<helper>`. `node_modules` is linked package by package, and the project's own packages lead to the copy's code.

**Coming back.** Fry merges three ways: where the helper began, your folder now, the helper's work. The checks run on the merged state. If one fails, it runs again without the work, to tell a new failure from an old one. Files are then written as plain changes, between two steps of the main agent or at the start of a turn, right after a checkpoint. If you save one of those files at that moment, nothing is written and the merge starts over.

**Different from the plan**

| Plan | Built | Why |
|---|---|---|
| Settings under `agents` | `helpers` | `agents` already holds ACP agents |
| `returns` in a brief | `done` | How to know it is finished matters more than the form of the answer |
| Merge with manager mode's code | A merge of its own | Manager mode commits to your branch. Here your branch, index and history stay as they are, and `/undo` works |
| The main agent sees the diff and merges | Fry brings in what passed | One step less, and the model cannot skip the checks. In `ask` mode you see the diff |
| A copy from the latest checkpoint | From the folder itself | A checkpoint may be older |
| `/agents` in Telegram | `/helpers` | `/agents` sets agents up |

**What it costs when on:** about 270 tokens more in each request.

## 15. Left for later (14b)

- "How are the others doing?" by voice; Hey Fry's sessions wait for each helper, as before.
- A larger measurement, on larger projects and stronger models, to decide the default.
- Windows: `node_modules` is not linked, as deleting a folder there can reach through such links. The helper is told that packages are missing.
- Python environments and other package folders are not linked.
- A helper on another provider's model, tried with a real key.
- Not tried on a real macOS or Windows machine; the tests run there with the next push.
