# Phase 2 — Context engine

**Status:** planned.

**Goal:** a multi-hour session keeps at least 90% of prompt tokens served from cache and survives a session switch with the task intact.

**Depends on:** Phase 1.

## Delivers

**Cache discipline** (4.3)
- [ ] Cache breakpoints on the last tool, the system parts and the conversation tail
- [ ] Frozen, sorted, append-only tool list; modes never change it
- [ ] Mid-session instruction changes appended as update messages
- [ ] `/usage` explains the last cache miss
- [ ] Cheap model for titles and summaries

**Context lifecycle** (4.4)
- [ ] Spill oversized tool results at write time
- [ ] Prune old tool results with no model call
- [ ] Precompute a summary in the background before the ceiling
- [ ] Compaction that reuses the cached prefix, with a structured summary
- [ ] Restore `AGENTS.md`, memory, todos, skills and recent files after compaction
- [ ] Session handoff: a linked child session with a reference brief, plus `session_search`
- [ ] Message roles stay typed through summarisation

**Safety** (4.5)
- [ ] OS sandbox on by default: workspace-only writes, network allowlist, fails closed
- [ ] Workspace trust before project hooks, MCP servers or plugins run
- [ ] Checkpoints: `/undo`, `/redo`, `/rewind`
- [ ] Untrusted-data wrapping for web, MCP and file content; injection scan of context files

**Subagents and background work**
- [ ] `task` tool: subagents with their own context; forks share the parent cache
- [ ] Background jobs and monitors; completion starts a new turn
- [ ] Budgets per session and subagent
- [ ] Desktop notifications when a task finishes or needs approval
- [ ] Stats view: tokens, cache hits, cost and tool timings per step

## Done when

- A scripted three-hour session holds a cache-read share of 90% or more.
- After a forced handoff, the new session finishes the task without the user repeating anything.
- `/rewind` restores files changed by both edits and shell commands inside the workspace.
