# Phase 0 — Foundations

**Status:** done, 15 Dec 2026.

**Goal:** a streamed reply renders flicker-free and can be replayed from the log.

## Delivered

- [x] pnpm TypeScript monorepo: `core`, `providers`, `tui`, `cli`
- [x] Append-only SQLite event log with per-session sequence numbers
- [x] Session runner that rebuilds each request from the log
- [x] Static system prompt; date and working directory sent as a user-role note only when they change
- [x] Provider interface with no vendor SDKs in core; implemented with `pi-ai` for Anthropic, Google, OpenAI and OpenRouter
- [x] Offline demo model that needs no API key
- [x] Interactive TUI: banner, streaming Markdown, thinking display, working indicator, status line, model and session pickers, message queue, esc to interrupt
- [x] `fry -p`, `--json`, `-c`, `-r`, `sessions`, `replay`, `models`
- [x] No telemetry; session logs stay on the machine

## How it was checked

- 27 tests, including terminal tests on a headless xterm: streaming never clears the screen, and replay draws exactly what the live session drew.
- The real binary in a pseudo-terminal: about 140 ms to first paint; zero screen clears over two streamed replies.

## Carried over

- **Real models are untested.** No API key was set on the build machine. Phase 1 starts by running Claude and Gemini through it.
- **OpenTUI was not evaluated.** It needs Node 26 or Bun. `pi-tui` met the targets, so it is the choice unless a later need reopens this.
