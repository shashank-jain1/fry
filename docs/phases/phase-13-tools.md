# Phase 13 — Tools

**Status:** plan, 22 Dec 2026.

**Goal:** the model has the few tools that matter, each cheap and hard to misuse, and they work the same with every model and agent.

**Depends on:** Phase 3 (MCP, skills), Phase 4 (tool server), Phase 6 (sandbox).

---

## 1. Today

Built in: `bash`, `edit`, `glob`, `grep`, `read`, `write`, `todo`, `task`, `web_fetch`, `session_search`, and by setting `memory`, `schedule`, `repo_map`, `skill`, `mcp_search`, `mcp_call`. Live control adds three.

| Gap | Effect |
|---|---|
| Claude Code and other agents get only live control and `pc` | Fry's other abilities are missing in the most used setup |
| No web search in Fry's own loop | It must already know the address |
| It cannot look at the web page it builds | "Looks right" is a guess |
| One change per `edit` call | A change over eight files takes eight calls or more |
| Up to 30,000 characters per command result | Costly, and paid again on every later step |
| MCP without sign-in in the browser or input | Many hosted servers cannot be used |

## 2. One set of tools for every agent

**Built for Claude on 22 Dec 2026:** with `agent/claude`, Claude gets Fry's system prompt and all of Fry's tools, and none of its own. "hi" went from 10-12k to about 6k input tokens. What follows is for Claude Code as itself and for other agents.

Fry already runs a small MCP server that hands tools to Claude Code, with every call going through Fry's permissions (`agents/tool-server.ts`, `callForAgent`). It serves only tools added by live control and the assistant.

**Change:** a tool can say `offer: "agents"`. First: `ask_user` (Phase 11), `task` (Phase 14), `memory`, `schedule`, `session_search`, `page` (§5).

- Not offered: what the agent already has (read, edit, shell).
- The set is fixed when the agent starts, so its cache stays valid.
- At most eight tools and 1,500 tokens of description. Measured, with a test that fails above it.

## 3. `web_search`

```ts
web_search({ query, site?, newer_than? })   // up to 8 results: title, address, two lines
```

- **Who searches:** the model provider's own search where it has one; otherwise a service you choose, with your key, or your own SearXNG. With none set, the tool is not listed.
- Results are untrusted text, like `web_fetch` today.
- **A search can leak.** The query is shown before it goes out in ask mode, and passes the same filter for secrets as logs do.

## 4. Several edits in one call

```ts
edit({ path, old_string, new_string })            // as now
edit({ changes: [{ path, old_string, new_string }, …] })   // up to 30, all or nothing
```

- All matches are checked before anything is written. One miss, and nothing changes; the reply names every miss at once.
- One approval with one diff.
- `apply_patch` for OpenAI models, which are trained on that form. It needs a key to test, so it waits for one.

## 5. `page`: see the web page it builds

A tool for testing, with its own empty browser profile. Not your browser: that is what live control is for.

```ts
page({ open: "http://localhost:3000" })
page({ do: [{ click: "e4" }, { fill: "e7", text: "Ada" }], expect: { text: "Saved" } })
page({ show: "tree" | "picture" | "console" | "network", width?: 390 })
```

- Same style as live control: a tree with references, batches, expectations. One thing to learn for the model.
- Uses Chrome, Edge or Chromium if installed. Fry downloads none by itself.
- **Local addresses only** by default. Others need approval, once per site.
- The picture goes to the model only when asked for, and to you in the reply.
- It counts as evidence in Phase 12: *opened /cart at two widths, no errors in the console.*

## 6. `run_code`: many calls, one reply

For work such as "read 40 files and count": the model writes a short script that calls Fry's tools, and only what the script prints comes back.

- JavaScript, in a separate process with nothing but a `tools` object. No files, network or environment.
- Each call inside goes through the same permissions, hooks and log as any other. Reading runs freely, the rest asks.
- Limits: 60 seconds, 200 calls, 8,000 characters printed.
- **Only where the sandbox works** (Linux and macOS now). On Windows it stays off until there is one.
- The biggest single risk in this phase. It gets its own security review before it is on by default.

## 7. Output that costs less

1. **Smaller limits:** test 30,000, 15,000 and 8,000 characters on the Phase 12 tasks. One study saved 14 to 26% with the same success at about 2,000 tokens.
2. **Keep what matters:** for known tools (test runners, compilers) keep the failures and the final count, not the first and last lines. The full text is in a file, as now.
3. **Say it once:** if a command gives the same output again, reply "same as before".

## 8. Clearer failures

Each tool error gets a kind, in the text and for Fry's own counting:

| Kind | Meaning | What the model is told |
|---|---|---|
| `fix-arguments` | Wrong or missing input | What was expected, with the nearest match |
| `changed` | The file or screen is no longer the same | Read again |
| `refused` | You, a rule or the sandbox said no | Why, and not to try another way |
| `try-later` | Network, busy | Fry already tried twice |
| `needs-user` | Sign in, password, hardware | Ask the user |

## 9. Jobs

`job({ list | read | wait_for: "Listening on" | stop })` replaces reading log files and `kill`, which differs on Windows. `wait_for` returns when the text appears, the job ends or time is up. That is the usual need with a dev server.

## 10. MCP

- **Sign in** through the browser, with tokens in the system's key store. Fry uses its own client registration, never another product's.
- **Input requests** through the question card (Phase 11).
- **Pictures** in results, for models that read them.
- A server that changes a tool's description after you approved it must be approved again.

## 11. Build order

1. Tools for agents (§2), with `ask_user`, `memory`, `schedule`.
2. Several edits; error kinds; jobs.
3. Output limits, measured.
4. `web_search`.
5. `page`.
6. MCP sign-in and pictures.
7. `run_code`, after its security review.

## 12. Done when

- [ ] The same request ("remember this", "every morning at 8", "ask me which") works with Claude Code and with Fry's own loop.
- [ ] A change over eight files takes one edit call.
- [ ] Fry starts a dev server, waits for it, opens the page, finds a broken button and shows it fixed.
- [ ] Tokens per solved task fall by 10% or more, with the same success.
- [ ] Built-in tools and system prompt together stay under 3,000 tokens. The test for this exists (`loop.test.ts`) and must keep passing.

## 13. Risks

| Risk | Answer |
|---|---|
| More tools confuse the model | Load the rare ones on demand; measure with and without each |
| `page` used on real sites with your data | Empty profile, local by default |
| Text on a page gives orders | Marked as untrusted, as now; gates do not depend on the model |
| A smaller limit hides the important line | Failures are kept first; the file is always there |
