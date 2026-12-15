# Phase 3 — Extensibility and workflows

**Status:** built on the `phase-3` branch, 15 Dec 2026; see section 14 for what was checked and what differs from this design. Not yet run against a real model.

**Goal:** people extend Fry without touching its source (skills, commands, agents, hooks and MCP servers written for Claude Code work unchanged), and chain agents, models and tools into workflows that can be stopped and resumed.

**Depends on:** Phase 2 (subagents, sandbox, budgets, trust).

---

## 1. What this phase adds

| Area | What the user gets | Built on |
|---|---|---|
| **Skills** | `SKILL.md` folders from Fry, Claude Code and the Agent Skills standard, loaded only when the model asks | A `skill` tool whose description lists names and one-line summaries |
| **Commands** | `/name args` expands a Markdown prompt template | `.fry/commands`, `.claude/commands` |
| **Custom agents** | `task` can start agents defined in Markdown, each with its own prompt, model and tool list | Phase 2 subagents |
| **Hooks** | Shell commands run before and after tools, on prompts, at stop and at session start, with Claude Code's JSON and exit-code contract | The permission gate |
| **MCP** | stdio and HTTP servers; their tools cost almost nothing until used | `mcp_search` and `mcp_call` |
| **Workflows** | YAML or script files that chain steps, each with its own agent, model, tools and budget; resumable from the log | Child sessions and the event log |
| **Coding** | Repo map, `/review`, `/security-review`, PDFs and notebooks in `read`, session export | — |

Three rules carry over from earlier phases and shape every design below:

1. **The prompt prefix never changes during a session.** Anything that extends the model's abilities must do so without adding or rewriting tool schemas mid-session. That is why skills, MCP tools and custom agents are reached through a fixed set of tools whose descriptions are decided when the session starts.
2. **Executable configuration needs a trusted folder.** A cloned repository must not run code on the user's machine just because Fry was started in it. Project hooks, project MCP servers and script workflows load only after `fry trust`. Text-only extensions (skills, commands, agents) load anywhere, because they can only ask the model to do things, and every action still passes the permission check.
3. **Everything is logged.** Workflow runs are sessions in the same log, so they can be listed, replayed and resumed.

## 2. Where extensions come from

| Kind | Project folders (nearest first) | User folders |
|---|---|---|
| Skills | `.fry/skills/<name>/SKILL.md`, `.claude/skills/…`, `.agents/skills/…` | `~/.config/fry/skills`, `~/.claude/skills`, `~/.agents/skills` |
| Commands | `.fry/commands/**/*.md`, `.claude/commands/**/*.md` | `~/.config/fry/commands`, `~/.claude/commands` |
| Agents | `.fry/agents/*.md`, `.claude/agents/*.md` | `~/.config/fry/agents`, `~/.claude/agents` |
| Hooks | `.fry/settings.json`, `.claude/settings.json`, `.claude/settings.local.json` (trusted only) | `~/.config/fry/config.json` |
| MCP servers | `.mcp.json`, `.fry/settings.json` (trusted only) | `~/.config/fry/config.json` |
| Workflows | `.fry/workflows/*.yaml`, `*.yml`, `*.mjs` (scripts trusted only) | `~/.config/fry/workflows` |

- Project folders are searched from the working directory up to the repository root.
- On a name clash the nearest project definition wins, then Fry's folder over `.claude` over `.agents`, then user folders. The loser is reported once in `/extensions`, not silently dropped.
- From `~/.claude` Fry reads only the `skills`, `commands` and `agents` folders. It never reads `~/.claude/settings.json` or any credentials file.

## 3. Skills

**Format** (the Agent Skills standard, as Claude Code uses it):

```markdown
---
name: pdf-forms
description: Fill in PDF forms. Use when the user asks to fill, flatten or inspect a PDF form.
allowed-tools: [bash, read]      # optional; advisory in Fry (see below)
---
# Filling PDF forms
…instructions, references to scripts/ and reference/ files next to SKILL.md…
```

- The `name` defaults to the folder name. Names are lower-case with hyphens; invalid ones are skipped with a warning.
- **Progressive disclosure.** The session gets one tool, `skill`, only when at least one skill exists. Its description lists each skill as `name: description`, sorted, each description cut to 200 characters. 20 skills cost about 600 tokens.
- Calling `skill {name}` returns the body of `SKILL.md`, preceded by `Base directory: /abs/path`, so relative references (`scripts/fill.py`, `reference.md`) can be read or run with the normal tools. The body is logged like any tool result, so it is cached from then on and survives compaction through the normal ladder.
- `allowed-tools` is advisory. Claude Code uses it to pre-approve tools while a skill runs. Fry does not widen permissions because a file said so; the field is shown in `/extensions`.
- The user can also start a skill directly: `/skill-name args` sends "Use the skill-name skill." plus the arguments. Commands win over skills on a name clash.

## 4. Commands

```markdown
---
description: Fix a GitHub issue
argument-hint: <issue-number>
model: sonnet          # optional: use this model for this one turn
---
Fix issue #$ARGUMENTS. Read the issue with `gh issue view $1`, find the cause, fix it and add a test.
```

- `/fix-issue 123` expands the template and sends it as the user message. The transcript shows `/fix-issue 123`, and the expanded text goes to the model.
- Substitutions: `$ARGUMENTS` (everything), and `$1`…`$9` (shell-like words). `@path` references in the expanded text are attached the same way as typed ones.
- Sub-folders become namespaces: `.fry/commands/git/pr.md` is `/git:pr`.
- **`` !`cmd` `` lines** (Claude Code runs these before sending) are not run in this phase. They are left in the text with a note, so the model can run them through `bash` under the normal permission check. Running them directly would bypass that check.
- **Built-in commands** shipped with Fry use the same format: `/review` (review the uncommitted diff, or a branch against its base) and `/security-review`.

## 5. Custom agents

```markdown
---
name: test-runner
description: Runs the test suite and reports failures with their causes. Use after code changes.
tools: read, grep, glob, bash    # optional; default: all of the parent's tools except task
model: haiku                     # optional; default: the parent's model
mode: plan                       # optional: plan | ask | auto-edit; never wider than the parent's mode
---
You run tests and explain failures. Never edit files…
```

- The `task` tool's `agent` parameter lists `explore`, `general` and every custom agent, with a one-line summary each, in its description. The list is fixed when the session starts.
- A custom agent runs as a Phase 2 subagent. It gets Fry's system prompt with the agent's body appended under `# Agent instructions`, only the tools it names, its model if given, and the parent's permission mode or a narrower one.
- Approvals from inside the agent surface in the parent's approval panel, as Phase 2 already does.
- An agent may not start further agents; `task` is always removed from its tools.

## 6. Hooks

### 6.1 Configuration

The configuration uses the same shape as Claude Code, so a `.claude/settings.json` hook block works unchanged:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "./scripts/check-cmd.sh", "timeout": 30 }] }
    ],
    "PostToolUse": [{ "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "npx prettier --write \"$(jq -r .tool_input.file_path)\"" }] }]
  }
}
```

**Events:**

| Event | When | Can block | Matcher |
|---|---|---|---|
| `PreToolUse` | Before a call is judged by the permission check | yes | tool name |
| `PostToolUse` | After a call returns, before the result is logged | adds feedback to the result | tool name |
| `UserPromptSubmit` | Before a user message is logged | yes; stdout adds context | — |
| `Stop` | When a turn ends with a final reply | yes: "continue, because…" | — |
| `SubagentStop` | When a subagent finishes | yes | — |
| `SessionStart` | When a session is created or resumed | no; stdout adds context | `startup`, `resume` |
| `SessionEnd` | When a session closes | no | — |
| `PreCompact` | Before compaction | no | `manual`, `auto` |
| `Notification` | When Fry waits for approval | no | — |

### 6.2 Tool names and inputs

Hooks see Claude Code's tool names and argument names, so existing scripts work:

| Fry tool | Hook `tool_name` | Argument mapping |
|---|---|---|
| `bash` | `Bash` | `command`, `timeout` (seconds in Fry → milliseconds in the hook), `run_in_background` |
| `read` | `Read` | `path` → `file_path` (absolute), `offset`, `limit` |
| `write` | `Write` | `path` → `file_path`, `content` |
| `edit` | `Edit` | `path` → `file_path`, `old_string`, `new_string`, `replace_all` |
| `grep` | `Grep` | same names |
| `glob` | `Glob` | same names |
| `task` | `Task` | `agent` → `subagent_type` |
| `todo` | `TodoWrite` | `todos` |
| `skill` | `Skill` | `name` → `skill` |
| `mcp_call` | `mcp__<server>__<tool>` | the MCP tool's own arguments |
| others | the Fry name | unchanged |

A matcher is a regular expression tested against the whole name (`Edit|Write`, `mcp__github__.*`). An empty matcher, or `*`, matches everything.

### 6.3 Contract

- **Input** on stdin, one JSON object: `session_id`, `transcript_path` (see Open), `cwd`, `hook_event_name`, `permission_mode`, plus the event's fields (`tool_name`, `tool_input`, `tool_response`, `prompt`, `source`, `trigger`, `stop_hook_active`).
- **Environment:** `CLAUDE_PROJECT_DIR` and `FRY_PROJECT_DIR` (the workspace root), and `FRY_SESSION_ID`.
- **Exit code 0:** success. For `UserPromptSubmit` and `SessionStart`, stdout is added to the conversation as context. Otherwise stdout is ignored unless it is JSON.
- **Exit code 2:** blocking error. `stderr` is fed back: to the model for `PreToolUse` (the call is denied with that reason) and for `PostToolUse` and `Stop`; to the user for `UserPromptSubmit` (the prompt is dropped).
- **Any other exit code:** a non-blocking error, shown to the user as a warning. The action goes ahead.
- **JSON on stdout** (exit 0) overrides the exit-code reading:
  - `{"continue": false, "stopReason": "…"}` stops the turn.
  - `{"decision": "block", "reason": "…"}` blocks (PostToolUse, Stop, UserPromptSubmit).
  - `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow" | "deny" | "ask", "permissionDecisionReason": "…"}}`.
  - `{"hookSpecificOutput": {"additionalContext": "…"}}` for UserPromptSubmit, SessionStart and PostToolUse.
  - `systemMessage` is shown to the user.
- **Timeout:** 60 seconds by default, per hook. A timed-out hook is a non-blocking error.
- **Several matching hooks** run in parallel. The strictest answer wins: deny, then ask, then allow.

### 6.4 How a hook decision meets the permission check

The normal check runs first, and the hook adjusts its answer:

1. **Anything the check denies stays denied.** That covers hard floors, the user's deny rules and plan mode's limits. A project script cannot widen what the user forbade.
2. **`deny`** denies, with the hook's reason as the message to the model.
3. **`ask`** asks the user, even where the mode or a rule would have allowed the call.
4. **`allow`** turns an "ask" into "allow", skipping the prompt.
5. **No answer** leaves the check unchanged.

The hook's decision is logged in `permission.decided` with `by: "hook"`.

### 6.5 Placement and cost

- Hooks run only when configured: a session with no hooks pays nothing.
- `PreToolUse` runs while the call waits in the scheduler, so it overlaps with other calls.
- `PostToolUse` feedback is appended to the tool result as `\n\n[hook] …`. It is part of the logged result, so a replay sees exactly what the model saw.

## 7. MCP

### 7.1 Configuration

```json
{
  "mcpServers": {
    "github": { "type": "http", "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" } },
    "sqlite": { "command": "uvx", "args": ["mcp-server-sqlite", "--db-path", "./data.db"], "env": { "LOG": "1" } }
  }
}
```

- The format is the same as Claude Code's `.mcp.json`. `type` is `stdio` (the default when `command` is set), `http` (streamable HTTP) or `sse` (legacy).
- `${VAR}` and `${VAR:-default}` in strings are filled from the environment, so tokens stay out of files.
- Servers start in the background when the session starts. Their tools are listed when the model first asks.

### 7.2 Deferred tools

A server can bring a hundred tools, around 20,000 tokens of schemas. Sending them all in every request would fill the context and bust the cache whenever a server came or went. Instead the session gets two fixed tools, and only when at least one server is configured:

- **`mcp_search {query?, server?}`** returns matching tools with their full input schemas: up to 10 matches, ranked by name and description words. The description of `mcp_search` lists the configured server names and the first-seen tool count of each, which is about 30 tokens per server.
- **`mcp_call {server, tool, arguments}`** runs a tool. Its arguments are validated against the tool's schema before the call, so errors come back as a clear message.

The prompt cost is therefore constant in the number of tools. A 100-tool server adds about 150 tokens until a tool is used.

### 7.3 Results, permissions, failures

- **Results:** text content is joined. Structured content is shown as JSON. Images and audio are noted as `[image: mime, N bytes]` (images to the model are Phase 4). Resource links are listed. Output is fitted with the spill rule (8,000 tokens).
- **Permission subject:** `server/tool`. Rules look like `mcp(github/get_*)`.
  - Tools annotated `readOnlyHint: true` count as reads: allowed in every mode, and scheduled in the read pool.
  - All other tools count as exec: asked in `ask` and `auto-edit`, allowed in `full`, denied in `plan`.
- **Failures:** a server that fails to start is reported once as a notice, and its calls return "Server x is not connected: <reason>". Calls time out after 120 seconds and are cancelled on Esc.
- **Elicitation:** a server's request for user input is declined in this phase, with a notice. The approval panel will take it in Phase 4.

## 8. Workflows

### 8.1 The YAML form

```yaml
name: fix-and-review
description: Plan, implement, test and review a change.
inputs:
  task: { type: string, required: true }
budget: { usd: 3 }
steps:
  - id: plan
    agent: explore
    model: sonnet
    prompt: |
      Plan how to do this: {{ inputs.task }}
      Return the files to change and the steps.
    output:                      # typed output: the agent must return this JSON
      type: object
      properties:
        files: { type: array, items: { type: string } }
        steps: { type: array, items: { type: string } }
      required: [files, steps]

  - id: implement
    agent: general
    tools: [read, edit, write, bash, grep, glob]
    prompt: "Carry out this plan: {{ steps.plan.output }}"
    budget: { usd: 1.5 }

  - id: fix-loop
    loop:
      max: 3
      until: "{{ steps.test.ok }}"
      steps:
        - id: test
          run: { tool: bash, args: { command: "pnpm test" } }    # deterministic: no model
        - id: fix
          if: "{{ !steps.test.ok }}"
          agent: general
          prompt: "The tests fail:\n{{ steps.test.output }}\nFix the code, not the tests."

  - id: reviews
    parallel:
      - { id: correctness, agent: explore, model: gemini-pro, prompt: "Review the diff for bugs. End with VERDICT: approve or VERDICT: reject." }
      - { id: security, agent: explore, model: sonnet, prompt: "Review the diff for security issues. End with VERDICT: approve or VERDICT: reject." }

  - id: ship
    gate: { approval: "Both reviews are done. Commit?" }
```

### 8.2 Step kinds

| Key | Runs | Output |
|---|---|---|
| `prompt` | An agent: `agent` (`explore`, `general` or a custom agent), with optional `model`, `tools`, `mode` and `budget` | The final text, or the parsed JSON when `output` is set |
| `run` | One tool, no model: `{tool, args}` | The tool's content; `ok` is false when it returned an error |
| `parallel` | Its child steps at once (at most 4 agents at a time) | An object keyed by child id |
| `foreach` | `step` once per item of a list: `foreach: "{{ steps.plan.output.files }}"`, `as: file` | A list, in item order |
| `loop` | `steps` again until `until` is true or `max` runs | The last iteration's outputs |
| `gate` | Approval (`approval: text`), a command (`run: …`, passing on exit 0) or a reviewer (`review: {prompt, agent, model}`, passing on `VERDICT: approve`) | `ok` |
| `workflow` | Another workflow file, with `inputs` | Its final output |

- Every step can take `if:` (it is skipped when false) and `continue-on-error: true`.
- A failing step stops the run unless `continue-on-error` is set, or the step sits inside a loop whose `until` can still turn true.

### 8.3 Expressions

- `{{ … }}` holds a path into `inputs`, `steps.<id>.output`, `steps.<id>.ok`, `item` / the `as` name, and `loop.index`.
- Comparisons and logic are supported: `==`, `!=`, `<`, `>`, `!`, `&&`, `||`, and string, number and boolean literals.
- There is no function call and no code. The evaluator is a small recursive-descent parser over that grammar, so a workflow file cannot run code by itself.
- A template that is exactly one `{{ }}` keeps the value's type (a list stays a list). Inside a larger string, objects are rendered as JSON.

### 8.4 Typed outputs

When a step has an `output` schema:

1. Fry adds this to the prompt: "End your reply with a JSON object matching this schema in a ```json block."
2. Fry parses the last JSON block and validates it with the same validator as tool arguments.
3. If it is invalid, Fry asks once more in the same child session, quoting the problem.
4. If it is still invalid, the step fails.

### 8.5 Runs live in the log

- A run is a session row with model `workflow:<name>`. Its events:
  - `workflow.started {name, source, digest, inputs}`
  - `workflow.step {path, status: started | finished | failed | skipped, output?, ok?, childId?, usage?, error?}`
  - `workflow.finished {status: done | failed | stopped, output?, error?}`
- Agent steps are child sessions with `parentId` set to the run, so each step's whole conversation can be opened with `fry replay`.
- Step paths are deterministic: `fix-loop[1].test`, `reviews.security`, `per-file[3]`.
- **Resume** (`fry workflow resume <run>`, or `/workflow resume`):
  - Fry reads the run's events and keeps every `finished` step's output.
  - It then runs the workflow again from the top, skipping those steps and reusing their outputs. Expressions see the same values, so control flow repeats exactly.
  - A step that was `started` but never finished runs again from scratch.
  - If the file changed since the run began (the digest differs), Fry warns and still resumes by path.
- **Budgets:**
  - A run's `budget.usd` caps the total cost of all its agent steps.
  - A step's `budget` caps that step alone, and is passed to the child session's Phase 2 budget.
  - When the run budget runs out, the current step is stopped and the run ends as `stopped`, so it can be resumed with a new budget.

### 8.6 Script workflows

For logic YAML cannot express, a `.mjs` file exports a function:

```js
export default async function (wf) {
  const plan = await wf.agent("plan", { agent: "explore", prompt: `Plan: ${wf.inputs.task}`, output: PlanSchema });
  const results = await wf.parallel(plan.files.map((f) => () => wf.agent(`edit:${f}`, { agent: "general", prompt: `Apply the plan to ${f}` })));
  const test = await wf.tool("test", "bash", { command: "pnpm test" });
  return { ok: test.ok, results };
}
```

- Every `wf.agent`, `wf.tool` and `wf.gate` call takes a step id as its first argument. That id is the resume key, so finished steps return their stored output instead of running again.
- Scripts run in-process and only in trusted folders, because they are code.

### 8.7 Running workflows

- `fry workflow list` lists workflows. `fry workflow run <name> --input task="…" [--model m]` runs one. `fry workflow resume <run-id>` resumes one. `fry workflow show <run-id>` shows a run.
- In the TUI, `/workflow <name> key=value …` runs a workflow. A live step list sits above the editor, in the same place as the task list: each step shows a spinner, ✓, ✗ or ⊘, its model, and its cost.
- Approval gates use the approval panel. Esc stops the run, and it can be resumed later.
- When the run finishes, its final output is added to the conversation as a note, so the user can ask about it.
- **Built-ins** ship in Fry:
  - `plan-implement-review`: plan, implement, test loop, review gate.
  - `research`: fan-out explore agents over sub-questions, then a synthesis step.
  - `bugfix`: reproduce, then a fix loop until the tests pass.
- **Recipes:** a folder with `workflow.yaml` and a `skills/` folder. Fry loads the recipe's skills while its run is active, so one folder can be shared to give someone both the workflow and the know-how it uses.

## 9. Coding features in this phase

- **Repo map** (`repo_map {path?, depth?}`): the file tree plus the top-level symbols of each source file, found with per-language patterns for TS/JS, Python, Go, Rust, Java, C and C++. It is ranked so recently changed and central files come first, and fitted to 4,000 tokens. Explore agents are told to start with it. Tree-sitter accuracy is left for later; patterns cover the common case without a native dependency.
- **`read` handles more formats:**
  - PDFs, through `pdftotext -layout` when it is installed, with pages as `offset`/`limit`.
  - Jupyter notebooks, as numbered cells with their outputs (images noted as `[image]`).
- **`/review`, `/security-review`**: built-in commands (see section 4).
- **Session export:** `fry export <session> [--format md|json] [-o file]` writes a readable Markdown transcript, or the raw events.

## 10. Implementation plan

| Package | New files | Changes |
|---|---|---|
| core | `extensions/frontmatter.ts`, `skills.ts`, `commands.ts`, `agents.ts`, `hooks.ts`, `builtin/`; `tools/skill.ts`, `tools/mcp.ts`, `tools/repo-map.ts`; `mcp/config.ts`, `mcp/manager.ts`; `workflows/schema.ts`, `expr.ts`, `engine.ts`, `script.ts`, `builtin/*.yaml` | `session.ts`: hook calls, custom agents and `systemPromptAppend`. `task.ts` becomes a factory over the agent list. `read.ts`: PDFs and notebooks. `events.ts`: workflow events. `permissions.ts`: `by: "hook"` |
| cli | — | `config.ts`: loads hooks, MCP and extension folders. `main.ts`: `fry workflow`, `fry export`, `fry extensions` |
| tui | `workflow.ts` (step list) | `app.ts`: commands, skills as commands, `/workflow`, `/extensions`, `/mcp` |

The work was split across agents along these file boundaries: extensions; hooks; MCP; workflows; and repo map, read formats, export and integration. The shared types (`extensions/types.ts`, the session options, the events) were written first, so no two agents edited the same file.

## 11. Testing

- **Skills:** discovery order and clashes; the frontmatter parser on Claude Code's own examples; a session test where the model calls `skill` and then uses a script next to it.
- **Commands:** substitution, namespaces, built-ins, and the TUI showing the typed form while the model gets the expansion.
- **Hooks:** real shell scripts for every exit code and every JSON field. A Claude Code example hook (a Bash command validator written for Claude Code) runs unchanged. The floor still wins over a hook's allow.
- **MCP:** a real stdio server and a real streamable-HTTP server, built with the MCP SDK in the test. 100 tools add under 1,000 tokens. Search, call, schema errors, server crashes, timeouts and abort are all covered.
- **Workflows:** a three-step workflow with a different model and tool set per step (a scripted provider checks which model and tools each request got). It is stopped midway and resumed without repeating finished steps. Also tested: loop, parallel, foreach, if, typed output with one retry, gates, budgets, and expression edge cases.
- **Coding:** repo-map ranking and fitting, a PDF fixture made with the test's own tooling, a notebook fixture, and export round trips.

## 12. Done when

- An existing Claude Code skill and hook run unchanged.
- A three-step workflow with a different model and tool set per step runs, is stopped midway, and resumes without repeating finished steps.
- An MCP server with 100 tools adds under 1,000 tokens to the prompt until a tool is used.

## 13. Moved to Phase 3b

These items are on the original checklist but are left for a follow-up, each for a stated reason:

- **Plugins** (hot-reloadable TypeScript adding tools, providers and UI): they need a stable public API, which should settle after the GUI work starts.
- **`run_code`** (scripts calling many tools): it needs a second sandbox layer for in-process code.
- **LSP diagnostics after edits**: they need language-server lifecycle management. No server is installed on the build machine to test against.
- **MCP OAuth and elicitation**: they need a browser flow and the approval panel's form mode.
- **Git workflow** (commits, PRs, worktree sessions, CI mode), the **skills hub** with trust tiers and scanning, **images in tool results**, and **session share**.

## 14. Result so far (15 Dec 2026)

**Built:** everything in sections 3–9, except what section 13 moves to Phase 3b.

| Area | Code | Tests |
|---|---|---|
| Skills, commands, agents | `core/src/extensions/{frontmatter,discover,skills,commands,agents,builtin-commands}.ts`, `tools/skill.ts` | `extensions.test.ts` (34) |
| Hooks | `core/src/extensions/hooks.ts`, call sites in `session.ts` | `hooks.test.ts` (30) |
| MCP | `core/src/mcp/{config,manager}.ts`, `tools/mcp.ts`, `mcp(...)` rules in `permissions.ts` | `mcp.test.ts` (24), with a real stdio server and a real streamable-HTTP server |
| Workflows | `core/src/workflows/*` | `workflows.test.ts` (31) |
| Coding | `tools/repo-map.ts`, `tools/formats.ts`, `export.ts` | `coding.test.ts` (6) |
| CLI | `cli/src/extensions.ts`, `cli/src/workflows.ts`; `fry extensions`, `fry workflow …`, `fry export` | — |
| TUI | `tui/src/workflow.ts`; `/workflow`, `/extensions`, custom commands and skills | `app.test.ts` (+3) |

**Done-when checks:**
- **An existing Claude Code skill and hook run unchanged.** A skill folder written for Claude Code loads and is used through `skill`. A Python Bash-validator hook written to Claude Code's documented contract, configured in `.claude/settings.json` with `$CLAUDE_PROJECT_DIR`, blocks `grep` in a real session; the model sees the hook's advice.
- **A three-step workflow with a different model and tool set per step runs, is stopped midway, and resumes without repeating finished steps.** A scripted provider checks the model and tool list of every request. The run is aborted during step 2, and on resume the provider gets no request for step 1.
  - Checked again in the real binary with a command-only workflow: Ctrl+C during the last step, then `fry workflow resume`. The trace file shows the finished steps ran once.
- **An MCP server with 100 tools adds under 1,000 tokens until a tool is used.** `mcp_search` and `mcp_call` together cost about 250 tokens. The test also asserts that the full schemas would cost over ten times as much.

**Totals:** 464 tests in 22 files pass, and `pnpm typecheck` is clean. The real TUI ran `/workflow` with its live step panel and `/extensions` at 110×34, with no screen clears.

**Differences from the design above:**
- **Loop and foreach indices start at 0**, e.g. `retry[0].check`.
- **`mcp_search` lists server names only**, not tool counts, because no tools are known when the session starts.
- **Workflow `run` steps run tools without the OS sandbox.** They still go through the permission check, so in `ask` and `auto-edit` a shell step asks; the sandbox's automatic approval does not apply to them.
- **A command's `model:` field is read but not applied yet.** Switching models for one turn would break the prompt cache; Phase 4's model routing will handle it.
- **Hooks get an empty `transcript_path`.** Fry's log is SQLite, not a JSONL file.
- **Commands and agents are not read from `.agents` folders**, because that convention defines only skills.
- **A Stop hook can send the model back to work once per turn**, so a hook cannot loop forever.

**Open:**
- **Real models.** Nothing in this phase has run against Claude or Gemini.
- **Section 13 items.** These move to Phase 3b, as section 13 sets out.
- **`/extensions` shows MCP tool counts only after a server's tools have been listed.**
