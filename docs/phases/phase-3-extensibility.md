# Phase 3 — Extensibility and workflows

**Status:** planned.

**Goal:** people can extend Fry without touching its source, and chain agents, models and tools into repeatable workflows.

**Depends on:** Phase 2 (subagents, sandbox, budgets).

## Delivers

**Extension points** (4.6)
- [ ] Skills: `SKILL.md`, read from `.fry/skills`, `.claude/skills` and `.agents/skills`, loaded on demand
- [ ] Commands: `.fry/commands/*.md`
- [ ] Custom agents: `.fry/agents/*.md` with tools, model and prompt
- [ ] Hooks with the Claude Code JSON and exit-code contract
- [ ] Plugins: hot-reloadable TypeScript that can add tools, commands, providers and UI
- [ ] MCP: stdio and HTTP, OAuth, elicitation; tools deferred by default
- [ ] `run_code`: scripts that call many tools and return only their output
- [ ] LSP diagnostics after edits

**Workflow engine** (4.12)
- [ ] YAML workflows in `.fry/workflows/`, and the script form for complex logic
- [ ] Per-step agent (Fry subagents and custom agents), model and tool allowlist
- [ ] Sequence, parallel, fan-out, loop and conditional steps
- [ ] Deterministic tool steps with no model
- [ ] Typed outputs between steps
- [ ] Runs recorded in the event log: resume after a stop, skip finished steps
- [ ] Gates: human approval, tests, reviewer verdict
- [ ] Budgets per run and per step
- [ ] Live step list in the TUI; `fry workflow run` and a slash command
- [ ] Built-ins: plan → implement → review → test, research fan-out, bug-fix loop
- [ ] Recipes: a workflow packaged with its skills for sharing

**Coding features** (4.11)
- [ ] Repo map
- [ ] `/review` and `/security-review`
- [ ] Git workflow: commits, branches, pull requests, worktree sessions, CI mode
- [ ] Notebooks, PDFs and images
- [ ] Skills hub with trust tiers and scanning
- [ ] Session export and share

## Done when

- An existing Claude Code skill and hook run unchanged.
- A three-step workflow with a different model and tool set per step runs, is stopped midway, and resumes without repeating finished steps.
- An MCP server with 100 tools adds under 1,000 tokens to the prompt until a tool is used.
