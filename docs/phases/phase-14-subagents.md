# Phase 14 — Subagents you can see and steer

**Status:** plan, 22 Dec 2026.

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

- [ ] You talk to Fry while two helpers work.
- [ ] No helper's edit reaches your folder without passing the checks, or your OK.
- [ ] It works with Claude Code as the main agent, with a helper on another model.
- [ ] On the Phase 12 tasks, helpers are used only where they save time or solve more. If they do neither, `general` helpers in the background stay off by default.

## 12. Risks

| Risk | Answer |
|---|---|
| Cost runs away | Four at once, a share each, shown live |
| Merges that fit in text but not in meaning | The checks run again after each merge, as manager mode does |
| The main agent believes a false report | Evidence from Fry's record, not from the text |
| Your plan's limits with several Claude Code helpers | Count them; default two for agent backends |
