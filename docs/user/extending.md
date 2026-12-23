# Extending Fry

Fry reads the same files as Claude Code, so an existing setup works unchanged. `fry extensions` (or `/extensions`) shows what was found for the current folder.

| What | Where | How it is used |
|---|---|---|
| Skills | `.fry/skills/<name>/SKILL.md`, `.claude/skills/…`, `.agents/skills/…`, and the same under `~/.config/fry`, `~/.claude`, `~/.agents` | Listed by name for the model, which loads one when it needs it; also `/name` |
| Commands | `.fry/commands/**/*.md`, `.claude/commands/**/*.md`, and the same under `~/.config/fry` and `~/.claude` | `/name args`; `$ARGUMENTS` and `$1`, `$2`… are filled in |
| Agents | `.fry/agents/*.md`, `.claude/agents/*.md` | The model can hand work to them; each has its own prompt, tools and model |
| Hooks | `hooks` in `.claude/settings.json`, `.fry/settings.json`, `~/.config/fry/config.json` | Shell commands around tool calls, prompts and stops |
| MCP servers | `.mcp.json`, `mcpServers` in `~/.config/fry/config.json` | stdio and HTTP servers |
| Workflows | `.fry/workflows/*.yaml` (or `.mjs` scripts) | Multi-step runs that can be stopped and resumed |
| Instructions | `AGENTS.md` (or `CLAUDE.md`) in `~/.config/fry/` and from the repository root down to the current folder | Sent with the first message |

A project's hooks, MCP servers and script workflows run programs, so they load only after `fry trust` (see [permissions-and-safety.md](permissions-and-safety.md#trust)).

## Skills

```markdown
---
name: release-notes
description: Write release notes from the git log since the last tag
---
1. Run `git describe --tags --abbrev=0` to find the last tag.
2. …
```

Only the name and description are in the prompt until the model loads the skill, so a long list of skills costs little.

## Commands

`.fry/commands/fix-issue.md`:

```markdown
---
description: Fix a GitHub issue
argument-hint: <issue number>
---
Read issue #$1 with `gh issue view $1`, find the cause, fix it, and add a test.
```

Then `/fix-issue 42`.

## Agents

`.fry/agents/reviewer.md`:

```markdown
---
name: reviewer
description: Reviews a diff for bugs and missing tests
tools: [read, grep, glob, bash]
model: role:reviewer
---
You review code changes. …
```

## Hooks

Same JSON and exit-code contract as Claude Code: events `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SubagentStop`, `SessionStart`, `SessionEnd`, `PreCompact`, `Notification`; a hook gets JSON on stdin; exit code 2 blocks and its stderr goes to the model.

```json
{
  "hooks": {
    "PostToolUse": [{ "matcher": "edit|write", "hooks": [{ "type": "command", "command": "pnpm prettier --write \"$(jq -r .tool_input.path)\"" }] }]
  }
}
```

## MCP servers

```json
{ "mcpServers": { "github": { "command": "github-mcp-server", "args": ["stdio"], "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } } } }
```

Their tools cost almost no prompt space: the model searches them with `mcp_search` and calls one with `mcp_call`. Each call goes through the permission check as `mcp__<server>__<tool>`.

### Servers that want a sign-in

```json
{ "mcpServers": { "charts": { "type": "http", "url": "https://mcp.example.com/mcp" } } }
```

```bash
fry mcp login charts
```

Your browser opens the server's page. Fry keeps the login for that address in `~/.config/fry/mcp-auth.json`, readable only by you, and renews it. `fry mcp logout charts` forgets it; `fry mcp list` shows which servers work.

When a server changes what it says about a tool you used before, Fry asks again before the next call.

## Workflows

```yaml
name: fix
inputs:
  bug: { type: string, required: true }
steps:
  - id: plan
    agent: explore
    model: role:planner
    prompt: "Find the cause of: {{ inputs.bug }}"
  - id: loop
    loop:
      max: 3
      until: "{{ steps.test.ok }}"
      steps:
        - id: fix
          agent: general
          prompt: "Fix it. Plan: {{ steps.plan.output }} {{ steps.test.output }}"
        - id: test
          run: { tool: bash, args: { command: "npm test" } }
```

`fry workflow run fix bug="dates off by one"`. Ctrl+C (Esc in a session) stops it; `fry workflow resume <run>` continues without repeating finished steps. Built in: `plan-implement-review`, `research`, `bugfix`.

## Themes

`/theme` opens a picker that previews each theme as you move through it; your choice is saved. Built in: `fry` (dark, the default), `fry-light`, `contrast`, and `plain` (no colour; chosen automatically when `NO_COLOR` is set).

Your own theme goes in `~/.config/fry/themes/<name>.json`:

```json
{ "extends": "fry", "colors": { "accent": "#7aa2f7", "ember": "#ff9e64" } }
```

Colour names: `ember`, `gold`, `accent`, `text`, `muted`, `faint`, `user`, `userBg`, `success`, `warning`, `error`, `thinking`, `code`, `link`, `ink`, `panel`. An unknown name or a bad colour is reported, and the rest still loads.

## Key bindings

`/keys` lists every action and its key. Change them in `~/.config/fry/keybindings.json`:

```json
{ "bindings": { "app.interrupt": ["escape", "ctrl+g"], "app.todos": "ctrl+t", "app.modelPicker": "ctrl+o" } }
```

Actions: `app.interrupt`, `app.cycleMode`, `app.quit`, `app.exit`, `app.modelPicker`, `app.sessions`, `app.search`, `app.scrollPageUp`, `app.scrollPageDown`, `app.scrollTop`, `app.scrollBottom`, `app.toggleThinking`, `app.todos`, `app.sendNext` (Alt+N), `app.sendNow` (no key until you give it one), `app.takeBack` (↑ in an empty box). The editor's own keys (Enter, Shift+Enter, Tab, Ctrl+A, …) stay as they are. An unknown action or a key bound twice is reported when Fry starts.

## Status line

A command of your own, drawn below the built-in status line (or instead of it):

```json
{ "statusLine": { "command": "~/.config/fry/statusline.sh", "position": "below" } }
```

The command gets JSON on stdin, with the same field names as Claude Code's status-line input where they overlap, so existing scripts mostly work: `session_id`, `model.id`, `model.display_name`, `workspace.current_dir`, `workspace.project_dir`, `cost.total_cost_usd`, `context.used_percent`, `mode`, `version`. Its first line of output is drawn; colours are kept. It runs on start, after each turn and on a mode or model change, at most every 300 ms, with 1 s to answer.

```sh
#!/bin/sh
jq -r '"\(.mode) · \(.model.display_name) · \(.context.used_percent)% context · $\(.cost.total_cost_usd)"'
```

Only your own config can set a status line, never a project's.
