# Permissions and safety

Fry asks before doing anything you have not allowed. This page explains what it may do on its own in each mode, how to change that, and the protections that apply whatever you choose.

## Modes

Change the mode with **Shift+Tab**, `/mode <name>`, `--mode <name>`, or `"mode"` in the config.

| Mode | Reads | Edits | Shell commands |
|---|---|---|---|
| `plan` | yes | never | read-only commands only |
| `ask` (default) | inside the project; asks outside | asks | asks, except read-only commands such as `ls`, `git status`, `grep` |
| `auto-edit` | inside the project; asks outside | yes, inside the project | yes when the sandbox runs them; otherwise asks |
| `auto` | as auto-edit | as auto-edit | as auto-edit, and **a guardian model** decides what auto-edit would ask you |
| `full` | yes | yes | yes |

`full` gives Fry the same rights as you, except for gated actions (sending, paying, deleting in live control) and the few commands that are never allowed.

### Unrestricted mode

`fry --unrestricted`, or `/mode unrestricted yes` in a session. Fry asks nothing and refuses nothing: no approvals, sandbox, rules, gates, or list of forbidden commands. It can wipe your home folder if the model gets it wrong, and `/undo` brings back only files in the project. Good for a machine or VM you can afford to lose; think twice anywhere else.

- **Only you can turn it on,** at the keyboard, for one session. Config files, projects, chats, schedules, editors and other agents cannot. A session opened again starts in `ask`.
- **Shift+Tab** leaves it and does not lead into it.
- **What stays:** Esc stops Fry at once, live control pauses when you touch the mouse, it still sees only the apps you gave it, and it never types into password fields. Your own hooks still run.
- **What the model refuses is up to the model.** Fry adds no content filter in any mode, and this one does not change the model. Claude, GPT and Gemini keep their makers' rules; for others, pick another model, such as one that runs on your computer (`ollama/<name>`).

## Auto mode and the guardian

In `auto`, every action that would otherwise ask you first goes to a second model, the **guardian**. It sees your recent messages, Fry's task list, and the action itself, and answers:

- **allow**: the action clearly serves what you asked for. It runs, and the card says `🛡 Guardian allowed …`;
- **deny**: the action is dangerous or plainly not what you asked (deleting things you did not mention, sending secrets out, disabling protections). Fry is told why and must do something else or ask you;
- **ask**: the action is plausible but reaches beyond your machine in a way that cannot be undone (pushing, deploying, publishing, messaging people, spending money), or the guardian is unsure. You get the usual approval panel, with the guardian's note.

Things to know:

- **Which model:** `roles.guardian` in the config, else `smallModel`, else the session's model. It must be an API model: an agent backend (`agent/…`) cannot be the guardian. With no API model available, auto mode behaves like ask, and Fry says so.
- **Fails safe:** if the guardian errors, times out (20 s) or answers nonsense, you are asked.
- **Not fooled by what Fry read:** the guardian does not see tool results or web pages, so text planted in a file or page cannot argue for its own action. The action is passed as data, not instructions.
- **Repeated blocks:** after three blocks in one turn, further actions come to you instead.
- **Memo:** an exact action the guardian allowed is not reviewed again in the same session.
- **Cost:** guardian calls are small (one call, no tools) and are counted in `/usage` and the session budget.
- **Your rules come first:** `ask` rules and actions that leave the sandbox always come to you; `deny` rules and hard floors are never reviewed.

`fry -p --mode auto "…"` is the sensible choice for unattended runs: routine work proceeds, risky work is blocked or refused.

## Rules

Add rules to `~/.config/fry/config.json` (or a project's `.fry/settings.json`, see [Trust](#trust)):

```json
{
  "permissions": {
    "allow": ["bash(pnpm test*)", "bash(git commit*)", "edit(src/**)"],
    "ask": ["bash(git push*)"],
    "deny": ["read(.env*)", "bash(curl*)", "web_fetch"]
  }
}
```

A rule is a tool name, optionally with a pattern: `bash(<command glob>)`, `read(<path glob>)`, `edit(...)`, `write(...)`, `web_fetch(<domain>)`, `web_search`, `page(<host:port>)`, `mcp__<server>__<tool>`. **Deny beats ask, ask beats allow, and allow beats the mode.**

`page` opens your project's files and servers Fry started without asking. Another server on this computer, or a website, is asked about once in a session. `web_search` and `web_fetch` ask in every mode but `full`.

## Hard floors

Some actions are refused in every mode, including `full`, whatever the rules say: deleting your home folder or `/` recursively, formatting disks, writing to raw devices, fork bombs, writing inside a repository's `.git` folder directly, and similar. These floors see through quoting, `sh -c`, `env`, `sudo` and command substitution.

## The sandbox

On Linux, shell commands run inside a [bubblewrap](https://github.com/containers/bubblewrap) sandbox when it is available (`fry doctor` tells you):

- the project folder and temp folders are writable; the rest of the file system is read-only;
- credential folders (`~/.ssh`, `~/.aws`, `~/.config/gcloud`, Fry's own key file, …) cannot be read at all;
- network access goes through a proxy that allows package registries and code hosts by default;
- `.git/config`, `.git/hooks` and `.fry` cannot be changed from inside, so a command cannot plant something git or Fry would run later outside the sandbox;
- environment variables that look like secrets (`*_TOKEN`, `*_KEY`, `*_SECRET`, passwords, database URLs, …) are removed.

Because a sandboxed command can only change the project, auto-edit runs it without asking. A command that needs to leave the sandbox (for example, one that must reach a host not on the list) is asked about.

```json
{ "sandbox": { "network": "allowlist", "allowDomains": ["api.example.com"], "write": ["~/.cache/my-tool"] } }
```

`"enabled": true` refuses commands when the sandbox cannot start; `"enabled": false` turns it off.

## Offline

`fry --offline` keeps everything on your computer. You need a model that runs here, such as one from [Ollama](https://ollama.com).

- Cloud models, other agents, MCP servers, web pages and web search are off. Your own SearXNG on this computer still works.
- Fry refuses any connection of its own that leaves the computer. `/offline` shows what is used instead, and what tried.
- On Linux, commands run without a network. On a Mac and Windows Fry cannot do that, so it asks before each command that does more than read.
- **Not covered:** apps Fry uses for you, such as your browser, and your own hooks.

## Where commands run: local, Docker, SSH

By default commands run on your machine (in the sandbox). Two other backends are available, chosen with `--exec` or `"exec"` in your own config (never a project's):

```bash
fry --exec docker          # a container per session, only the project mounted
fry --exec ssh:devbox      # on another machine, over your own ssh config
```

```json
{ "exec": { "backend": "docker", "docker": { "image": "node:24-bookworm", "network": "none" } } }
{ "exec": { "backend": "ssh", "ssh": { "host": "devbox", "dir": "~/fry-work", "exclude": ["node_modules"] } } }
```

- **Docker:** one container per session, running as your user, with only the project folder mounted at the same path. The network is `none` by default, so commands count as sandboxed. With a network, they are asked about. If the image is not there, Docker pulls it. The container is removed when the session ends.
- **SSH:** the project is synced to the remote folder with rsync before each command and changes come back after. Deleted files come back as deletions only if you have not edited them locally meanwhile. Fry uses your ssh config, keys and known hosts, and never adds keys or host keys. There is no sandbox on the remote side, so commands are asked about (or reviewed in auto mode). On a Mac, install the usual rsync first (`brew install rsync`): the one that comes with macOS cannot bring changes back.

File tools (read, edit, write) always work on your local copy.

## Trust

A cloned repository could contain settings that try to give themselves access. So a project's `.fry/settings.json` can only make Fry **stricter** (add `deny` and `ask` rules, set roles) until you run `fry trust` in that folder. Before trust, these are ignored, and Fry tells you so:

- `allow` rules, `mode`, `checks`, and an agent backend as the project's `model`;
- hooks, project MCP servers and script workflows, which all run programs.

Skills, commands and agents load anywhere, because they can only ask the model to do things, and every resulting action still goes through the permission check. A project's agent cannot use an agent backend as its model, and a project cannot choose the guardian, until you trust it. Some settings are never taken from a project at all: `exec`, `statusLine`, `theme`, `keybindings`.

**Changes made during a session.** A command or tool could rewrite a trusted project's `.mcp.json`, hook settings or script workflows, and the next session would run them. So when a Fry session changes one of those files, Fry says so, and the file is not loaded again until you have read it and run `fry trust` again. Your own later edits load as usual.

## Answering an approval

Besides yes, yes for this session and no, you can:

- **change the command**, then run it. Fry's model is told what really ran, and a forbidden command stays forbidden;
- say **yes to all** when several wait. Actions Fry always asks about are still answered one by one.

Each request says whether `/undo` can bring the change back. That comes from Fry's code, not from the model.

MCP servers may ask you for input in the same way as Fry does, with the server's name on the card. Requests for passwords, keys and tokens are refused.

## Undo

File tools follow symbolic links to where they really point, so a link inside the project that points outside it counts as outside.

Fry snapshots the project before each turn that changes files (in a separate git store, not your repository). `/undo` puts back the last turn's changes; `/rewind` picks an earlier point. This covers changes made by agent backends too.

## What Fry never does

- reads or copies other tools' credentials (Claude Code's or Codex's login files, for example). Agent backends sign in themselves;
- runs `npx -y` or installs anything without showing you the command and getting your OK;
- sends your keys anywhere but the provider they belong to, or writes them to logs;
- adds SSH keys or host keys;
- updates itself without asking.

If you find a way around any of this, please report it privately (see the repository's security policy) rather than in a public issue.
