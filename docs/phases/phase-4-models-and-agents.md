# Phase 4 — Models and agents

**Status:** planned.

**Goal:** Fry works with any model or subscription the user has, and can manage other agents on the machine.

**Depends on:** Phase 3 (workflow engine, custom agents).

## Delivers

**Models** (4.7)
- [ ] models.dev catalog and custom OpenAI-compatible endpoints; local models through Ollama
- [ ] Switch model mid-session, compacting first
- [ ] Sign in with ChatGPT (needs acceptance on OpenAI's open-source route)
- [ ] GitHub Copilot login
- [ ] Fallback chains and key pools, always visible when they act
- [ ] Routing file: roles (`planner`, `editor`, `reviewer`, `summariser`, `guardian`) mapped to models

**Agent backends** (4.8)
- [ ] ACP client; discovery from the ACP registry and a PATH probe
- [ ] Claude Agent backend, driving the user's own logged-in `claude`
- [ ] Codex backend; Google's CLI over ACP
- [ ] Pick a backend in the model picker and run a whole turn on it
- [ ] Fry as a worker: ACP server and MCP server

**Manager mode** (4.8)
- [ ] Plan, delegate each task to an agent in its own git worktree, stream progress
- [ ] Answer each agent's permission requests through Fry's policy engine
- [ ] Verify outside the worker: diff, tests, optional second-model review
- [ ] Agent teams: shared task board and mailboxes; kanban view in the TUI

**Workflows, continued** (4.12)
- [ ] External agents as step runners
- [ ] Multi-model step types: council, arena, architect/editor, second opinion
- [ ] Oracle and Librarian subagents; goal mode

## Done when

- Fry delegates two tasks to two different agents, verifies both, and merges only the one that passes.
- One workflow runs steps on Claude, Gemini and an external agent in a single run.
- Killing a provider mid-run moves the step to the fallback model and says so.

## Open

- Claude subscription use through the Claude Agent backend is contested in Anthropic's terms. Ask before advertising it.
