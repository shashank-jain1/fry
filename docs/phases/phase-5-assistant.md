# Phase 5 — Personal assistant

**Status:** planned.

**Goal:** Fry is reachable from chat apps, acts on a schedule, and remembers.

**Depends on:** Phase 3 (skills, MCP, workflows). Phase 4 is not required.

## Delivers

**Gateway** (4.9)
- [ ] `fry gateway` daemon on the same core and protocol
- [ ] Adapter interface: connect, send, edit, typing, approval card, media
- [ ] Telegram first; then Slack, WhatsApp Cloud API, Discord; then email, Matrix, Signal, webhooks
- [ ] Default deny, with pairing codes approved in the CLI
- [ ] In chat: edit-in-place progress, tool-activity bubbles, approve and deny buttons, slash commands
- [ ] Remote control of a running session from the phone

**Scheduling and triggers**
- [ ] Cron from natural language; a fresh session and budget per run; delivery to a chosen chat; `[SILENT]`
- [ ] Webhook triggers
- [ ] Workflows started by cron, webhook or chat message (4.12)
- [ ] Proactive daily briefs

**Memory and learning**
- [ ] `MEMORY.md` and `USER.md` as a frozen snapshot per session; per-fact files
- [ ] Full-text search over past sessions
- [ ] Background review that saves or patches skills and memory
- [ ] Taste learning from accepted and rejected edits
- [ ] Profiles: separate work and personal setups

**Reach**
- [ ] Connectors: mail, calendar, drive, notes, GitHub, Linear
- [ ] Browser through accessibility snapshots; WebMCP behind an experimental flag
- [ ] Voice notes in, spoken replies out; image generation
- [ ] Personality: `SOUL.md`, output styles, per-platform tone
- [ ] Push notifications; OpenAI-compatible API server mode

## Done when

- A scheduled job delivers its result to Telegram.
- A command needing approval is approved from the phone and continues.
- A fact told on Monday is recalled in a new session on Tuesday.
