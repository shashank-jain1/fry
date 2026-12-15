# Phase 1 — Coding agent

**Status:** next.

**Goal:** Fry can fix a real bug in a repository end to end: find it, edit files, run the tests, and show its work.

**Depends on:** Phase 0. Needs a Claude or Gemini API key for testing.

## Delivers

**First**
- [ ] Run Claude and Gemini through the Phase 0 build and fix what breaks

**Agent loop** (4.1)
- [ ] Multi-step loop: model calls tools, results go back, repeat until done
- [ ] Tool calls start as soon as their arguments finish streaming
- [ ] Read-only tools run in a parallel pool; writes are admitted by path; shell is a barrier; results commit in model order
- [ ] Steer (delivered after the current tool batch) as well as queue
- [ ] Loop guard: nudge at 3 identical calls, halt at 6; per-session step cap
- [ ] Retries with jittered backoff and retry-after; continuation after an output-limit stop

**Tools** (4.2)
- [ ] `read`, `write`, `grep`, `glob`
- [ ] `edit` with read-before-edit, exact then normalised matching, and a nearest-lines hint on a miss
- [ ] `patch` for models that do better with it; the tool shown is chosen per model
- [ ] `bash` with a persistent working directory, timeouts, background runs, and large output spilled to a file with a preview
- [ ] `todo`, and a `tool_search` registry so later tools can load on demand
- [ ] Three-part tool results: machine value, model-facing text, UI metadata

**Permissions** (4.5)
- [ ] Modes: plan, ask, auto-edit, full access; Shift+Tab cycles
- [ ] Allow / ask / deny rules, deny wins; hard floors that apply in every mode
- [ ] Approval prompt in the TUI with allow once, allow always, deny

**Terminal** (4.10)
- [ ] A card per tool call: running, done, failed, duration
- [ ] Inline diffs for edits
- [ ] Pinned todo panel, created after the prompt for multi-step work
- [ ] `@` file mentions and `!` shell mode
- [ ] Mode shown in the status line

**Project context and secrets**
- [ ] Load `AGENTS.md`, with `CLAUDE.md` as a fallback
- [ ] API keys in the OS keychain through `fry auth`; redaction in logs and tool output

## Done when

- Fry fixes a seeded bug in a sample repo without help, on both Claude and Gemini.
- Always-loaded tools plus the system prompt stay under about 3,000 tokens.
- A destructive command is blocked in every mode.
