# Phase 2 — Context engine

**Status:** in progress, started 15 Dec 2026, on the `phase-2` branch while Phase 1 is finished on `main`.

**Goal:** a multi-hour session keeps at least 90% of its prompt tokens served from cache, survives running out of context with the task intact, can undo anything it did to the files, and cannot damage the machine outside the workspace.

**Depends on:** Phase 1 (tools, loop, permissions). Real-model checks need an Anthropic or Gemini API key.

---

## 1. What this phase adds

Phase 1 gives Fry hands. Phase 2 makes long sessions cheap, safe and reversible:

| Area | Problem | Answer |
|---|---|---|
| **Cache** | One changed byte early in the prompt re-bills the whole conversation | Fingerprint every request, explain every miss, and never rewrite history except in deliberate, logged steps |
| **Context** | The window fills up | A four-step ladder: spill → prune → compact → hand off to a new session |
| **Reversibility** | The agent edits and runs commands | A checkpoint of the workspace at every step; `/undo`, `/redo`, `/rewind` |
| **Containment** | A command can touch anything the user can | An OS sandbox around every shell command, on by default |
| **Delegation** | Noisy searches fill the context | Subagents with their own context; forks that reuse the parent's cache |
| **Accounting** | Spend is invisible until the bill | Budgets, per-step statistics, notifications |

The rule that makes this work is the one from Phase 0: **the log is the source of truth, and the request is a pure function of the log.** Pruning, compaction, rewinding and handoff are therefore all *events*. Each one changes what the projection produces from that point on, exactly once, and the log still holds everything that was ever said.

## 2. Context accounting

- **Usable window** = the model's context window − the output reserve (the model's maximum output, capped at 20,000 tokens).
- **Current size** = prompt tokens + output tokens of the last model reply (exact, from the provider) + an estimate for anything logged since (characters ÷ 4).
- Thresholds are fractions of the usable window and can be changed in config under `context`:

| Threshold | Default | What happens |
|---|---|---|
| `pruneAt` | 0.50 | Old tool output is cleared, if it frees enough to be worth a cache miss |
| `precomputeAt` | 0.70 | A summary is written in the background while work continues |
| `compactAt` | 0.85 | The conversation is compacted before the next model call |
| `handoffAfter` | 3 | At the fourth compaction, Fry switches to a new session instead |

## 3. The context ladder

Cheapest step first. Each step is tried only when the one before it was not enough.

### 3.1 Spill (at write time)

From Phase 1: any tool result over its limit keeps its head and tail in the conversation and goes to a file in full. Phase 2 adds a second, global cap in the loop: no single result may exceed 4% of the usable window, whatever the tool says.

### 3.2 Prune (no model call)

Old tool output is the bulk of a long session and is rarely needed again. Pruning replaces it with a one-line placeholder:

```
[Output cleared to save context (4,812 characters). Use session_search with call id "call_17" to get it back.]
```

- **Protected:** the most recent 40,000 tokens of tool output, everything in the current turn, and results under 1,000 characters.
- **First to go:** superseded reads — a `read` of a file that was read again or edited later.
- **Worth it or not at all.** Pruning changes old messages, so the next request misses the cache from the first pruned message on. A prune pass therefore runs only when it frees at least 20,000 tokens, and it clears everything eligible in one go rather than a little each turn.
- **Free when the cache is cold.** If more time has passed since the last request than the cache lifetime (5 minutes, or 1 hour with long retention), the next request misses anyway. Fry prunes then with no minimum.
- It is recorded as one `context.pruned` event listing the call ids. The projection applies it; the original output stays in the log.

### 3.3 Compact (one cached model call)

When pruning is not enough, the older part of the conversation is replaced by a summary.

**How the summary is made.** Fry sends *the same request as the last one* — same system prompt, same tools, same messages — with one more user message asking for the summary. Everything up to that last message is already in the provider's cache, so the summary costs a cache read plus its own output instead of a full re-read of the conversation. The roles stay typed: the model sees real user, assistant and tool messages, not a flattened transcript, so text planted in a tool result is still marked as tool output while being summarised.

**What the summary contains.** Fixed sections, so nothing important depends on the model's mood:

1. **Objective** — what the user wants, in their words where possible
2. **Requirements** — constraints and preferences the user stated
3. **Decisions** — what was decided and why
4. **Work state** — what is done, what is half-done, what was tried and failed
5. **Next move** — the exact next step
6. **Relevant files** — paths with line pointers and one line on each
7. **Open questions** — anything waiting on the user

**What is kept verbatim.** The most recent turns, up to 20% of the usable window, cut at a message boundary so that no tool call is separated from its result.

**What is restored.** A summary alone loses the working set, so the first message after compaction also carries, freshly read:

- the project instructions (`AGENTS.md`)
- the current todo list
- the five most recently read or edited files, up to 5,000 tokens each and 15,000 in total (or 8% of the usable window, whichever is smaller, so a summary still frees room on small-window models)
- the environment note

All of it is stored inside the `context.compacted` event, because everything the model sees must be in the log.

**Precompute.** At `precomputeAt` Fry starts the summary request in the background and keeps working. If `compactAt` is reached later and the background summary is ready, compaction is instant: the summary covers everything up to where it was started, and everything since is kept verbatim. The user never waits for a summary in the middle of a task.

**Triggers.** Automatically before a model call at `compactAt`; when a provider rejects a request as too long; or by hand with `/compact [what to focus on]`.

**Failure.** If the summary request fails or returns nothing, Fry retries once, then falls back to pruning with no protection and tells the user. It never continues with a broken conversation.

### 3.4 Hand off (a new session)

A summary of a summary of a summary drifts. After `handoffAfter` compactions, when the last compaction left the window above `pruneAt` (another one would free too little), or on `/handoff`, Fry stops compacting and switches to a **linked child session**.

The child starts with a **reference brief** built from structured state, not from re-summarising:

- the summary, written the same cached way as a compaction
- the todo list
- every file the parent read or changed, taken from its tool events, with line counts
- paths of spill files that still exist
- the parent session id

and it has the **`session_search`** tool, which searches the log of the current session and all its ancestors: user messages, replies, tool calls and full tool results, including everything pruned or compacted away. So the brief can be short: exact details are one tool call away.

The switch happens inside the running `Session` object — the loop carries on under the new id — so an automatic handoff in the middle of a task needs nothing from the user. The UI shows a divider with both ids. The parent is untouched and can be resumed with `fry -r <id>`; `/handoff undo` returns to it.

### 3.5 What the user sees

- The status line's context meter turns yellow at `pruneAt` and red at `compactAt`.
- A one-line notice for each step: "Cleared 31k tokens of old tool output", "Compacted: 142k → 24k tokens", "Switched to a new session (ses_…) — the old one is kept".
- `/context` shows the breakdown: system prompt, tools, instructions, conversation, tool output, free space.

## 4. Cache discipline

- **Breakpoints.** pi-ai places cache markers on the last tool, the system prompt and the last message. A test captures the outgoing Anthropic request and checks all three, so an upgrade cannot silently lose one.
- **Request fingerprint.** Every reply records a short hash of the system prompt and of the tool list that were sent.
- **`/usage` explains the last miss.** When a reply's cache read is much smaller than the previous request's size, Fry works out why, checking in this order: the model changed; the system prompt changed; the tool list changed; the context was pruned or compacted; the conversation was rewound; more time passed than the cache lifetime; an earlier message differs (it names the first one that does). Because requests are rebuilt from the log, Fry can reconstruct both requests and compare them without having stored either.
- **Instruction changes.** At the start of each turn Fry checks whether `AGENTS.md` changed on disk. If so, the new text is appended as an update note. The original stays where it was, so the prefix is intact.
- **Small model.** A cheap model (`smallModel` in config; by default the cheapest of the configured provider) writes session titles after the first reply. Summaries use the session's own model by default, because only that model can read the cached prefix; `context.summaryModel: "small"` trades the cache hit for a cheaper model.

## 5. Checkpoints

A **shadow git repository** records the workspace, so undo also covers what shell commands did.

- It lives in Fry's data folder, keyed by the workspace path. It never touches the project's own `.git`, index, hooks or config.
- A checkpoint is taken when a turn starts and after every step in which a tool could have written (any `write`, `edit` or `bash` call).
- It honours the project's `.gitignore`, skips files over 10 MB, and turns itself off with a notice in workspaces with more than 50,000 files or when the workspace is the home folder.

| Command | Files | Conversation |
|---|---|---|
| `/undo` | Back to the start of the last turn | The last turn is hidden from the model |
| `/redo` | Forward again | The turn is shown again |
| `/rewind` | Pick any earlier user message: back to the state just before it | Everything after it is hidden |
| `/rewind --files` or `--chat` | Only one of the two | |

- A rewind first takes a checkpoint of the current state, so it can itself be undone.
- Only files that differ are touched. Files created since are removed; files deleted since are brought back.
- Rewinding the conversation is an event (`conversation.rewound`) that hides a range of the log from the projection. Nothing is deleted.
- **Not covered:** changes outside the workspace, nested git repositories, and anything that is not a file (a database row, a sent message, a pushed commit). The rewind notice says so when the turn ran commands.

## 6. Sandbox

Every `bash` command runs inside an OS sandbox unless the mode is **full**.

| | Default |
|---|---|
| **Filesystem, read** | Everything, except credential folders: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`, cloud and package-manager tokens, other agents' credential stores, and Fry's own key file |
| **Filesystem, write** | The workspace, a private temp folder, and paths listed in `sandbox.write` |
| **Network** | Through an allowlist proxy: package registries and code hosts by default, plus `sandbox.allowDomains`. `sandbox.network` can be `off`, `allowlist` or `on` |
| **Plan mode** | The workspace is mounted read-only as well |

- **Linux:** bubblewrap. Network isolation is a private network namespace; the proxy is reached through a Unix socket bridged with socat. **macOS:** Seatbelt, in Phase 6 with the other platform work.
- **Fails closed.** If the sandbox cannot start, the command does not run. Fry says why and how to proceed.
- **Escape hatch.** A command that cannot work in the sandbox can be retried with `unsandboxed: true`. That always asks the user, whatever the mode or rules, and says what it is asking for.
- **Fewer prompts.** In auto-edit mode a sandboxed command runs without asking, because it cannot do more than the edits that mode already allows. In ask mode commands still ask.
- **Proxy decisions are visible.** A blocked host is reported in the tool result ("blocked: example.com is not on the allowlist"), so the model can say what it needs instead of guessing.
- The `.git` folder of the workspace stays writable for git commands; hooks folders and the shell startup files are read-only.

## 7. Trust and untrusted content

- **Workspace trust.** A folder is untrusted until the user says otherwise (`fry trust`, or the prompt on first start). In an untrusted folder, the project's `.fry/settings.json` can only tighten permissions. Trust is stored per path in the user's config and covers subfolders. Hooks, MCP servers and plugins (Phase 3) check the same store.
- **Instruction files are scanned.** `AGENTS.md` and `CLAUDE.md` are checked for hidden characters (zero-width, bidirectional and tag characters are removed), instructions inside HTML comments, and phrases typical of prompt injection. Findings are shown to the user as a warning; in an untrusted folder the file is not sent until the user accepts.
- **Wrapping.** Content from outside the user's control is wrapped as `<untrusted-data source="…">` with the closing tag escaped inside, and the system prompt tells the model it is data. Phase 2 uses it for `session_search` results and restored files; web and MCP content use it from Phase 3.

## 8. Subagents

The `task` tool runs a job in a separate session with its own context and returns only the result.

| Agent | Tools | Runs |
|---|---|---|
| `explore` | read, grep, glob, read-only shell | In parallel with other explorers |
| `general` | everything | One at a time, as a barrier, like a shell command |

- **Fork.** With `fork: true` the child starts from the parent's exact conversation up to the current step, plus the task. Its first request shares the parent's cached prefix, so a fork that needs the context costs little.
- **Permissions** are the parent's. A child's approval request is shown in the parent's UI, labelled with the agent.
- **Budget.** Each child has a step limit (40) and a share of the parent's remaining budget. A child that hits a limit returns what it has, marked incomplete.
- **Result.** The child's final message, capped at 8,000 characters with the rest spilled. The child's whole log stays linked to the parent and is searchable.
- **Display.** A card per subagent with its current tool and running token count. A full tree view comes with the Phase 4 task board.
- Children cannot start their own subagents.

## 9. Background work, budgets, notifications, statistics

- **Background jobs.** When a job started with `bash … background` exits, Fry records it. If a turn is running, the model is told at the next step. If Fry is idle, a new turn starts with the job's result, so "run the tests and tell me" works without waiting. Line-by-line monitors are deferred to Phase 3.
- **Budgets.** `budget: { usd, tokens, steps }` per session, checked before every model call. At 80% the status line warns; at 100% the turn stops and the user can raise the limit with `/budget`.
- **Notifications.** When a turn that took more than 30 seconds finishes, or an approval has waited 10 seconds, Fry sends a desktop notification (`notify-send` on Linux, the terminal's own notification sequence elsewhere). Off with `notifications: false`.
- **`/stats`.** A table per step: model, prompt tokens, cache-read share, output tokens, cost, time to first token, and each tool with its duration.

## 10. Data model

New logged events:

| Event | Fields | Effect on the projection |
|---|---|---|
| `context.pruned` | call ids, tokens freed, reason | Those results become placeholders |
| `context.compacted` | summary, first kept sequence number, restored instructions, todos and files, trigger, usage | Everything before the kept tail is replaced by the summary message |
| `context.handoff` (first event of a child) | parent id, brief | Becomes the child's first user-role message |
| `session.handoff` (in the parent) | child id, reason | None |
| `context.fork` (first event of a forked subagent) | parent id, up-to sequence number | The parent's conversation up to that point is prepended |
| `conversation.rewound` | to sequence number, checkpoint id | Hides the range after that point |
| `conversation.restored` | which rewind | Shows the range again |
| `checkpoint.created` | id, label | None |
| `job.finished` | job id, command, exit code, output tail | A user-role note |
| `subagent.finished` | child id, agent, usage, incomplete | None (the tool result carries the text) |

`assistant.message` gains `request: { system, tools }` — two short hashes. `context.instructions` gains `update: true` for a mid-session change.

## 11. Code layout

```
packages/core/src/
  context/accounting.ts    Usable window, size estimate, thresholds
  context/prune.ts         Choosing what to clear
  context/compact.ts       Summary request, kept tail, restore set
  context/handoff.ts       Reference brief, child session
  context/cache.ts         Request fingerprints, explaining a miss
  context/stats.ts         Per-step statistics
  checkpoints.ts           Shadow git: snapshot, diff, restore
  sandbox/bwrap.ts         Building the bubblewrap command
  sandbox/proxy.ts         Allowlist proxy
  sandbox/policy.ts        Defaults, config, protected paths
  trust.ts                 Workspace trust store
  untrusted.ts             Wrapping and the instruction-file scan
  subagents.ts             Running a child session for the task tool
  tools/task.ts            The task tool
  tools/session-search.ts  The session_search tool
  budget.ts                Limits and checks
packages/cli/src/notify.ts Desktop notifications
```

## 12. Testing

- **Scripted long session.** A test drives several hundred turns with large tool results through the scripted provider and checks that pruning, precompute, compaction and handoff fire in order, that every request is a valid conversation, and that the simulated cache-read share stays above 90%.
- **Prefix stability.** After any sequence of events, the request for step *n+1* must start with the request for step *n*, except where a prune, compaction or rewind event sits between them.
- **Cache-miss explanations:** one test per cause.
- **Breakpoints:** a captured Anthropic request with all three markers.
- **Checkpoints** on temporary folders: edit, create, delete, shell changes, ignored files, undo, redo, rewind to the middle.
- **Sandbox**, run for real with bubblewrap: writes outside the workspace fail, credential folders are unreadable, network off blocks, the allowlist lets one host through and blocks another, and a missing bubblewrap refuses to run.
- **Subagents:** isolated context, fork prefix equality, approval forwarding, budget stop.
- **With a real model** (needs a key): a three-hour scripted task for the cache target, and a forced handoff mid-task.

## 13. Delivers

**Cache discipline**
- [ ] Breakpoint test on the outgoing request
- [x] Request fingerprints and cache-miss explanation (`/cache`)
- [x] Instruction changes appended as updates
- [x] Small model for titles

**Context ladder**
- [ ] Global spill cap
- [x] Prune with protection, supersession and the cold-cache rule
- [x] Compaction through the cached prefix, with the seven sections and the restore set
- [x] Background precompute
- [x] Overflow recovery
- [x] Handoff to a linked child session with a reference brief
- [x] `session_search` over the session and its ancestors
- [x] `/compact`, `/handoff`, `/context`

**Safety**
- [x] Shadow-git checkpoints; `/undo`, `/redo`, `/rewind`, plus `/back` to leave a handoff
- [x] bubblewrap sandbox with the allowlist proxy; fails closed; `unsandboxed` escape with approval
- [x] Workspace trust store and `fry trust`
- [x] Instruction-file scan and untrusted-data wrapping

**Delegation and accounting**
- [x] `task` tool with `explore` and `general` agents, and forks
- [x] Background job completion starts a turn
- [x] Budgets and `/budget`
- [x] Desktop notifications
- [x] `/stats`

## 14. Done when

- A scripted three-hour session holds a cache-read share of 90% or more.
- After a forced handoff, the new session finishes the task without the user repeating anything.
- `/rewind` restores files changed by both edits and shell commands inside the workspace.
- A sandboxed command cannot write outside the workspace, read `~/.ssh`, or reach a host that is not on the allowlist.

## 15. Risks and open questions

- **Summary quality is the model's.** The fixed sections, the kept tail and `session_search` limit the damage of a poor summary, but cannot remove it.
- **Same-model summaries cost output tokens at the main model's price.** The cache read makes the input cheap; `summaryModel: "small"` is there for users who prefer the other trade.
- **Parallel cached requests.** Precompute sends a second request on the same prefix while the main loop runs. Providers allow this, but rate limits may bite on small plans; precompute backs off after a rate-limit error.
- **Sandbox friction.** Some tools need paths or hosts that are not allowed by default. A blocked host is named in the tool result with the setting that allows it. Package-manager caches (`npm`, `pnpm`, `yarn`, Go modules, anything using `XDG_CACHE_HOME`) are pointed into the sandbox's private temp folder, so they work but are not shared between sessions yet.
- **Known sandbox limits (Linux, as built).**
  - `/run` is empty inside, so Docker, D-Bus, ssh-agent and gpg-agent are unreachable; commit signing fails. A path in `sandbox.write` brings a socket back.
  - Each command gets its own PID and network namespace: a dev server started in one command cannot be reached from the next unless `network` is `on`, and a background job can only be stopped by Fry (it stops when the session ends).
  - Tools that ignore proxy variables (git over SSH, raw sockets) have no network in allowlist mode. CONNECT is not inspected, so domain fronting through a shared CDN is possible.
  - `.git/config` stays writable so git works; a command could set `core.hooksPath` or `core.fsmonitor`, which takes effect the next time git runs outside the sandbox.
  - Model API keys are removed from the environment inside; other secrets in the environment are not.
  - Without bubblewrap (macOS, or Linux without it), commands run unsandboxed and Fry says so at start, unless `sandbox.enabled` is `true`, which refuses commands instead.
- **Shadow git on huge repositories** may be slow on the first checkpoint. It runs in the background after the first one and never blocks a model call for more than two seconds.
- **Open:** whether rewinding the conversation should also rewind the todo list (current answer: yes, it follows the log).
