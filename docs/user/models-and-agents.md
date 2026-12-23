# Models and agents

Fry can run on an API model (about 40 providers), a local model, or a coding agent you already have installed. You can mix them: one model for the conversation, cheaper ones for summaries and the guardian, an agent for a delegated task.

## Choosing a model

- `/model` in a session lists every provider and agent Fry knows, set up or not. Pick a provider to choose one of its models (or to type its key first); pick an agent to choose its model.
- `--model <ref>` for one run, `"model"` in the config as the default. The model you last picked with `/model` is used next time unless one of those names another.
- `fry models` lists models from providers that have a key (`--all` for every provider, `--refresh` to update the catalogue from models.dev).

A model reference is one of:

| Form | Example |
|---|---|
| An alias | `sonnet`, `opus`, `haiku`, `fable`, `gemini`, `flash`, `demo` |
| Your own alias | `"aliases": { "fast": "groq/openai/gpt-oss-120b" }`, then `--model fast` |
| `provider/model` | `anthropic/claude-sonnet-5-5`, `openrouter/qwen/qwen3-coder` |
| A local model | `ollama/qwen3` (a running Ollama is found automatically) |
| A role | `role:planner` (see below) |
| An agent | `agent/claude`, `agent/claude/haiku`, `agent/opencode/<model>` |

## Keys

```bash
fry auth set anthropic            # typed hidden, saved to ~/.config/fry/auth.json (mode 600)
fry auth add anthropic --label work   # a second key; a rate-limited key rests while the next is used
fry auth list
fry auth remove anthropic
```

Environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, …) take priority over saved keys.

## Your own endpoint

Any OpenAI- or Anthropic-compatible API:

```json
{
  "providers": {
    "work": {
      "api": "openai-completions",
      "baseUrl": "https://llm.example.com/v1",
      "apiKeyEnv": "WORK_KEY",
      "models": [{ "id": "qwen3-coder", "contextWindow": 131072 }]
    }
  }
}
```

Then `--model work/qwen3-coder`.

## Roles

Some jobs inside Fry use a role rather than the session's model, so the same setup works with any provider:

| Role | Used for |
|---|---|
| `planner` | Splitting goals in manager mode; planning steps in workflows |
| `editor`, `reviewer`, `oracle` | Workflow steps and the `oracle` subagent |
| `driver` | The model a live session (`fry live`) runs on; the session's model when unset |
| `summariser` | Compacting long conversations |
| `guardian` | Reviewing actions in auto mode (must be an API model) |

```json
{ "roles": { "planner": "opus", "reviewer": "gemini", "summariser": "haiku", "guardian": "haiku" }, "smallModel": "haiku" }
```

`smallModel` is used for session titles, and for the guardian when no `guardian` role is set.

## Fallback

If a model fails before writing anything (down, overloaded, rate-limited), the request moves to the next model in its chain and Fry says so:

```json
{ "fallback": { "anthropic/claude-sonnet-5-5": ["google/gemini-3.8-flash"], "*": ["openrouter/auto"] } }
```

## Agent backends

`fry agents` lists the coding agents on your machine that Fry can drive: anything that speaks the Agent Client Protocol (opencode, Gemini CLI, Hermes, …), plus Claude Code and the GitHub Copilot CLI, which Fry drives through their headless modes.

With `--model agent/claude` (or picking it in `/model`), the agent becomes the model: each turn runs on it, but under Fry's screen, log, todo panel and approval prompts. The agent signs in with its own login. Fry never reads its credentials.

- **Set up from inside Fry:** `/agents` installs an agent (with npm, no sudo) or runs its sign-in, after showing you the command. From the shell: `fry agents install <id>`, `fry agents login <id>`.
- **Its own models:** `agent/claude/opus`, `agent/opencode/anthropic/claude-sonnet-5-5`.
- **Claude as a model, not as an agent:** with the `claude` command installed, `agent/claude` uses only Claude's models and your own sign-in. The system prompt, the tools, the permissions, subagents, memory and `AGENTS.md`/`CLAUDE.md` are Fry's; your Claude Code settings, hooks, skills and MCP servers are not loaded. "hi" costs about 6k input tokens, against 10k to 12k with Claude Code's own prompt. The `claude` command adds one line saying it is a Claude agent and a short note about the machine; it also shortens long conversations itself.
- **Claude Code as itself:** `"claude": { "tools": "lean" }` in the config runs Claude Code with its own prompt and core tools, `"full"` with all of them, and a list with those named.
- **Whose sign-in:** Fry starts your unchanged `claude` command and never sees its credentials. Anthropic does not let products route other people's plan logins through themselves, so if you offer Fry to others, have them read [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) or use an API key.
- **Limits:** an agent runs with your rights. Fry checks what it asks for, but an agent whose own settings allow edits can change files without asking. Fry tells you when that happens, and `/rewind` undoes it. Plan mode switches the agent to its own read-only mode where it has one. The guardian cannot be an agent.

## Helpers

Fry can hand a part of the work to a helper: `explore` only reads, `general` may edit, and [your own agents](extending.md) work the same way. By default Fry waits for each one.

With `/helpers on`, or `"helpers": { "background": true }` in the config, Fry goes on while they work:

- **Each helper that edits works in its own copy** of the project, with your uncommitted changes in it. Your folder changes only when its work comes in, as plain uncommitted changes: your branch, your commits and what you staged stay as they are. `/undo` takes it back.
- **Its work comes in only when the checks pass** (your `checks`, or the project's type check and tests), run on your folder's state with the change in it. If a check fails that passed before, the work stays out, on a branch named `fry/…`. If nothing could be proven, Fry asks you. In `ask` mode it always asks, once, with the whole change.
- **Both changed the same lines?** Nothing is written over. The helper's copy shows both versions, and Fry sends it back to settle them, or tells you.
- **You see them** above the input box. `/helpers` opens one: its conversation, live, and what you type goes to it.
- **Esc** stops Fry, not the helpers. Esc again stops them, too. What they did is kept.
- **Closed Fry while they worked?** Next time it lists them: `/helpers go t1` goes on, `/helpers drop t1` forgets it.

| Command | |
|---|---|
| `/helpers` | List them, open one |
| `/helpers send t1 <message>` | Tell it something |
| `/helpers stop t1`, `stop all` | Stop |
| `/helpers show t1` | What came back, and what Fry saw |
| `/helpers take t1` | Bring its work in as it is |

It needs a git project with at least one commit. Elsewhere, and with commands in Docker or over SSH, helpers that edit share your folder and work one at a time. Installed `node_modules` are shared with the copy (not on Windows); other packages may have to be installed there.

## Manager mode

```bash
fry delegate "add retries to the client; add a --verbose flag" --agents opencode,claude --check "pnpm test" --review
```

The planner splits the goal into tasks. Each task goes to an agent in its own git worktree. Fry then verifies each one itself: the diff, your checks, and optionally a second model's review. Tasks that pass are merged one at a time, with the checks re-run after each; a failed task stays on its `fry/…` branch for you to look at. In ask mode each merge waits for your approval. `/delegate` does the same inside a session, with a live task board.

## Fry as an agent for others

- `fry acp` runs Fry as an ACP agent, for Zed, JetBrains or another manager.
- `fry mcp` runs Fry as an MCP server, so another agent can hand it tasks.
