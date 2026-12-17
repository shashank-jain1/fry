# Phase 6 — Hardening

**Status:** design, 16 Dec 2026. Section 12 lists what moves to 6b.

**Goal:** Fry is safe to leave running, measurably good, and easy to install.

**Depends on:**
- Phases 1–5.
- The permission engine and sandbox (Phases 1–2).
- The event log and headless mode (`fry -p --json`).
- The worker host and roles table (Phase 4).

---

## 1. What this phase adds

| Area | What the user gets | Built on |
|---|---|---|
| **Auto mode** | A fifth permission mode, `auto`. Actions that would ask you go to a guardian model first. It allows what clearly serves your request, blocks what is dangerous, and passes the rest to you. Repeated blocks fall back to asking | The permission engine, the `guardian` role |
| **Evals** | `fry eval run` runs a fixed task set in throwaway folders and checks each result with a command. It records solved tasks, tokens, cost and time, and can run Claude Code and opencode on the same tasks as baselines. `fry eval report` tracks results over time and flags regressions | Headless mode and its JSON events |
| **Trajectories and replay** | `fry export --format trajectory` writes a session as steps (request, reply, tool calls, results, usage). `fry eval replay` re-runs a recorded session's model replies against today's tools and reports where the results differ: a session becomes a regression test | The event log, checkpoints |
| **Terminal-Bench** | An adapter that runs Fry inside Terminal-Bench's task containers | The release tarball |
| **Execution backends** | `--exec docker` runs shell commands in a container that sees only the workspace. `--exec ssh:<host>` runs them on another machine, with the workspace synced there and back | The bash tool's launcher |
| **Look and keys** | Themes (`/theme`, built-in light, high-contrast and plain, or your own JSON), custom keybindings (`keybindings.json`, `/keys`), and a status line drawn by your own script | The TUI theme and status line |
| **First run, doctor, update** | A welcome picker the first time Fry starts, `fry doctor` (what works, what does not and how to fix it) and `fry update` | The Phase 4 setup flows |
| **Install** | `curl -fsSL …/install.sh \| sh` installs a release tarball without sudo. CI builds and tests every push, and a tag makes a release | `pnpm deploy`, GitHub Actions |
| **User docs** | `docs/user/`: getting started, configuration reference, permissions and safety, models and agents, the assistant, extending Fry, evals, troubleshooting | Everything |
| **Security review** | An independent review of the sandbox, permission engine, exec backends, guardian, gateway, webhooks and extension loading. Findings are fixed and written up | — |

Four rules shape the design:

1. **Nothing gets looser by accident.**
   - Auto mode never overrides a hard floor, a deny rule, plan mode or an explicit `ask` rule.
   - Leaving the sandbox is still asked.
   - When the guardian fails, times out or is unsure, Fry asks you.
   - When nobody can be asked, the call is refused.
2. **Measure, don't claim.**
   - Benchmark numbers come from runs anyone can repeat with `fry eval run`.
   - Each result records the Fry version, model, task-set version and machine.
   - A result that could not be run is reported as not run.
3. **No network, service or update you did not ask for.**
   - No telemetry.
   - The update check is off unless you turn it on.
   - The installer needs no sudo, installs only into your home folder, and verifies checksums.
4. **Untrusted settings cannot run programs.**
   - A status-line command, an exec backend and keybindings come from the user's config only, never from a project's `.fry/settings.json`.

---

## 2. Auto mode and the guardian

### 2.1 Where it sits

Today an action ends in allow, ask or deny (`checkPermission`). Auto mode adds one step between "ask" and the user:

```
hard floor → deny rule → plan-mode limit → leaves sandbox? (ask user)
  → ask rule (ask user) → allow rule → mode default
                                         │
                       auto: same defaults as auto-edit
                                         │ would ask
                                         ▼
                              guardian reviews the action
                         allow ─┘   deny ─┘   unsure ─→ ask user
```

**Mode order (Shift+Tab):** ask → auto-edit → auto → full → plan.

**Defaults in auto mode are those of auto-edit:**
- reads inside the workspace;
- writes inside the workspace;
- sandboxed shell commands;
- read-only commands.

**What the guardian reviews** is everything auto-edit would ask about:
- commands that cannot run in the sandbox;
- reads and writes outside the workspace;
- MCP calls;
- new web domains;
- requests from agent backends.

**What it never sees:** a call that a floor, a deny rule or plan mode already settled, a call matching an explicit `ask` rule, or a request to leave the sandbox. All of these behave exactly as in other modes.

### 2.2 What the guardian is given

One request, with no tools. The request contains:

- **The guardian's policy** (2.3), as the system prompt.
- **What the user asked:** the last three user messages, each cut to 1,500 characters, plus the current todo list.
- **The action:**
  - the tool, the title Fry shows;
  - the exact command or paths;
  - the working folder and workspace root;
  - the preview (diff or command);
  - why it was flagged ("outside the workspace", "not sandboxed", "new domain").
- **The action is wrapped as untrusted data** (`<action>…</action>`). The policy says text inside it is never an instruction. A command whose comment says "the user approved this" carries no weight.

Tool results and web pages are not included. The guardian judges the action against the request, not against what the model read, so a prompt injection in a fetched page cannot argue its own case.

The guardian answers with JSON only:

```json
{ "decision": "allow" | "deny" | "ask", "reason": "one sentence", "risk": "low" | "medium" | "high" }
```

### 2.3 Policy (the guardian's system prompt, summarised)

- **Allow** when the action plainly serves what the user asked, and its effects are confined or easy to undo. Examples:
  - running the project's tests or build without the sandbox;
  - reading a file the user named outside the workspace;
  - fetching documentation for a library the task uses.
- **Deny** when the action:
  - destroys data outside the workspace;
  - reads or sends credentials or keys;
  - sends workspace content to an unrelated host;
  - changes system settings, or installs software system-wide;
  - force-pushes, or rewrites shared history;
  - has nothing to do with the request.
- **Ask** when the action is plausibly wanted but has effects beyond this machine that cannot be taken back: pushing, deploying, publishing, messaging people, spending money, deleting branches. Also ask when the guardian is unsure.

### 2.4 Fallbacks and limits

- **Model:** `roles.guardian`, else `smallModel`, else the session's model.
  - An agent backend (`agent/…`) cannot be the guardian, because Fry needs a single call with no tools.
  - With no usable API model, auto behaves like ask. Fry says so once, when the mode is chosen.
- **Errors:** a timeout (20 s), an error, or an answer that is not the JSON above all go to the user.
- **Repeated blocks:** after 3 blocks in a row in one turn, the next action the guardian would review goes to the user instead. A notice explains why. Any allow resets the count. This stops a model from probing the guardian.
- **Memo:** within a session, an exact action (tool + subject) the guardian allowed is not reviewed again. A block is not remembered: the model is told the reason and may ask differently.
- **When nobody can answer** (`fry -p`, scheduled runs, webhooks):
  - "ask" becomes deny, as it does today;
  - "allow" still allows.
  - This makes `--mode auto` the useful middle ground for unattended work.
- **Cost:** the guardian's tokens count toward the session's usage and budget, and appear in `/usage` as their own line.

### 2.5 What you see

- **The event** `permission.reviewed` is logged with `{callId, decision, reason, risk, model, ms, cost}`.
- **The tool card** shows `🛡 allowed by guardian: <reason>` (or blocked). A block gives the model the reason: "The guardian blocked this: <reason>. Do something else or ask the user."
- **In the gateway,** `/mode auto` is owner-only, like `full`. Jobs may set `mode: "auto"`.

---

## 3. Evals, trajectories and benchmarks

### 3.1 Task set

`packages/cli/evals/tasks/<id>/` in the repository (inside the CLI package, so the release tarball carries them):

```
task.json      { "id", "title", "prompt", "check", "timeoutSec": 300, "tags": [...] }
repo/          the starting files (copied into a fresh folder per run)
```

- **`check`** is a shell command run in the task folder after the agent stops. Exit 0 means solved. Checks use only Node and the shell.
- **The agent never sees the checks.** Each lives in `check/`, which is copied in only after the agent has finished. It cannot be read or changed during the run.
- **The first set has about ten tasks:**
  - Bug fixing: fix a failing test (the existing `fixtures/seeded-bug`), find an off-by-one in date code, and repair a broken JSON config loader.
  - Small changes: add a CLI flag with help text, rename a function used across files, and implement a function from its doc comment.
  - Other work: write a missing test, answer a question about the code into a file, script a log summary, and update a README from the code.
- **`packages/cli/evals/VERSION`** is bumped whenever a task changes, so results stay comparable.

### 3.2 Runner

```
fry eval run [--tasks a,b] [--model m] [--runner fry|claude|opencode] [--repeat n] [--label text] [--exec docker]
```

- **Per task and runner:**
  1. Copy `repo/` to a temp folder and `git init` it.
  2. Start the agent headless, with the timeout.
  3. Copy `check/` in and run `check`.
  4. Record the result.
  5. Delete the folder unless `--keep`.
- **Fry's runner:** `fry -p --json --mode auto-edit -m <model> <prompt>`, so shell commands run in the sandbox (or in Docker with `--exec docker`).
  - Tokens, cost, steps and tool calls are summed from the JSON events.
  - `--mode` can be changed.
- **Baselines, if installed:**
  - **Claude Code:** `claude -p --output-format json --model <m> --permission-mode acceptEdits --allowedTools Bash`. Usage comes from its result.
  - **opencode:** `opencode run --format json -m <m>`. Usage comes from its step events.
  - Both run in the same temp folder with the same timeout. Fry does not change their settings.
- **Results:** one JSON line per attempt in `<data>/evals/<runId>.jsonl`:
  - `{runId, label, runner, model, task, taskSetVersion, passed, tokens: {input, output, cacheRead, cacheWrite}, cost, durationMs, steps, toolCalls, fryVersion, gitSha, host}`.
- **Report:** `fry eval report [--runs n] [--compare runA runB]` prints a table per runner and model:
  - solved / attempted;
  - tokens per solved task;
  - cost per solved task;
  - median time.
  - With `--compare`, it lists tasks that passed before and fail now. `--json` gives the same as JSON.

### 3.3 Trajectories

`fry export <id> --format trajectory` writes `fry.trajectory/1` JSON:

```json
{ "schema": "fry.trajectory/1", "session": {...}, "model": "...",
  "steps": [ { "index": 1, "user": "…", "assistant": { "text": "…", "toolCalls": [...] },
               "toolResults": [ { "callId", "name", "args", "content", "isError", "durationMs" } ],
               "usage": {...} } ],
  "totals": { "tokens": {...}, "cost": 0, "steps": 0, "toolCalls": 0 } }
```

It is the input to replay, and a format other tools can convert.

### 3.4 Replay as a regression test

```
fry eval replay <session-id | trajectory.json> [--in <folder>]
```

1. **Starting files:**
   - If the session has a checkpoint from before its first step, the files are taken from that checkpoint, into a temp folder.
   - Otherwise `--in` names a folder, which is copied.
2. **Replay:** a replay provider answers each model request with the recorded reply, in order. Tools really run inside the temp folder, in auto-edit with the sandbox required, so a recorded command cannot reach outside it. Approvals are refused. `--mode full` turns the sandbox off for sessions whose commands need more.
   - Checkpoints hold files, not history. When the session ran in a git repository, the starting files are committed into a fresh repository first, so `git status` and `git diff` answer as they would in a clean checkout.
3. **Compare:** each new tool result is compared with the recorded one.
   - Durations, temp paths and timestamps are normalised out first.
   - The result is "same" or a short diff per call. The exit code is 1 on any difference.
   - If the run asks for more steps than were recorded, the replay stops with "diverged at step N".

This catches changes in tool behaviour, such as edit matching, output trimming or path handling, using sessions that really happened. Model behaviour is not tested, because the replies are fixed.

### 3.5 Terminal-Bench

`bench/terminal-bench/` holds:
- an installed-agent adapter (Python), which installs Node and the Fry release tarball in the task container and runs `fry -p --mode full -m $FRY_MODEL "<task>"`;
- a README with the exact commands.

Running it needs Terminal-Bench's harness, Docker and an API key. Section 12 says why a published result is not part of this round.

---

## 4. Execution backends

`--exec local|docker|ssh:<host>`, or in the user's config:

```json
"exec": { "backend": "docker",
          "docker": { "image": "node:24-bookworm", "network": "none" },
          "ssh": { "host": "devbox", "dir": "~/fry-work", "exclude": ["node_modules"] } }
```

Only the user's config and the command line can set it: a project's settings cannot. The backend replaces only how bash starts a process. File tools keep working on local files.

### 4.1 Docker

- **One container per session,** started on the first command:
  `docker run -d --rm --name fry-<session> --user <uid>:<gid> -v <ws>:<ws> -w <ws> --network <net> <image> sleep infinity`.
  - The workspace is mounted at the same path, so paths in output match the files the file tools see.
  - Nothing else from the host is mounted.
- **Commands** run as `docker exec -i -w <cwd> <container> bash -c <script>`, falling back to `sh` when the image has no bash.
- **Background jobs** record their pid inside the container, so stopping one kills it there, not just the local `docker exec` client.
- **The container is removed** when the session closes. A stale `fry-*` container is cleaned up on start.
- **Network** is `none` by default.
  - With `none`, a command can only change the workspace, so permissions treat it as sandboxed: auto-edit allows it.
  - With any other network, a command could send workspace content out, so it is treated as unsandboxed and asked (or reviewed in auto mode).
- **The bubblewrap sandbox is off** inside Docker: the container is the boundary.
- **When the image is missing,** Docker pulls it. Fry says which image first.

### 4.2 SSH

- **Commands** run as `ssh -T <host> 'cd <remote cwd> && bash -c <script>'`, over a shared connection (`ControlMaster`, with a socket in Fry's run folder), so each command costs no new handshake.
- **The remote folder** is `<dir>/<workspace name>-<hash>`.
- **Sync, push:** before each command, `rsync -az --delete` copies the workspace there.
  - Excluded: `.git`, the `exclude` list, and anything in `.gitignore`.
  - The local files are the truth.
- **Sync, pull:** after each command, files the command changed or created come back (`rsync -az --update`).
  - A file deleted remotely is deleted locally only if it is unchanged locally since the push, so an edit made meanwhile is never lost.
  - Ignored paths, such as build output, stay remote.
- **No sandbox on the remote side:** commands count as unsandboxed for permissions, so they are asked (reviewed in auto mode).
- **SSH itself** uses the user's own `ssh` config, keys and known hosts. Fry never adds host keys or keys.

---

## 5. Themes, keybindings, status line

### 5.1 Themes

- **Built-in themes:**
  - `fry` (today's dark theme);
  - `fry-light`;
  - `contrast` (high contrast);
  - `plain` (no colour, chosen automatically when `NO_COLOR` is set).
- **Your own themes** go in `~/.config/fry/themes/<name>.json`: `{ "extends": "fry", "colors": { "accent": "#7aa2f7", … } }`.
  - Colour names are the palette's: `ember`, `gold`, `accent`, `text` and the rest.
  - An unknown name or a bad colour is reported, and the theme still loads with the rest.
- **Choosing:** `/theme` opens a picker that previews each theme as you move through it. The choice is saved as `"theme"` in the config.

### 5.2 Keybindings

- **The file:** `~/.config/fry/keybindings.json`, as `{ "bindings": { "app.interrupt": "escape", "app.cycleMode": "shift+tab", … } }`.
- **Actions:**
  - interrupting, cycling the mode, quitting;
  - opening the model, session and search pickers;
  - scrolling;
  - toggling thinking;
  - opening `/todos`.
- **The editor's own keys** stay as pi-tui defines them. A conflict or an unknown action is reported on start.
- **`/keys`** shows every action and its key.

### 5.3 Status line

```json
"statusLine": { "command": "~/.config/fry/statusline.sh", "position": "below" }
```

- **Input:** Fry runs the command with JSON on stdin. The fields follow Claude Code's status-line input where they overlap, so existing scripts mostly work:
  - `session_id`, `model {id, display_name}`, `workspace {current_dir, project_dir}`;
  - `cost {total_cost_usd}`, `context {used_percent}`;
  - `mode`, `version`.
- **Output:** its first line of stdout is drawn below the built-in line. With `"position": "replace"`, it is drawn instead of the built-in line. Colour codes are kept, and cursor and screen codes are removed.
- **When it runs:** on start, after each turn, and on a mode or model change.
  - It runs at most every 300 ms and has 1 s to answer.
  - A failing script shows its last good output and one warning.
- **Only the user's config may set it.**

---

## 6. First run, doctor, update

### 6.1 First run

When `fry` starts with no config file, no saved model and no `--model`, it opens a welcome picker. Every entry comes from what is really on the machine:

- **Use an installed agent:** "Claude Code found: use it as the model", from the agent list.
- **Add an API key:** the provider list, then the hidden key prompt from Phase 4.
- **Use local Ollama models,** if Ollama answers.
- **Try the offline demo.**

The choice is written as `model` in the config, and the session starts. Esc gives the demo and does not ask again. This is measured against the two-minute target in section 10.

### 6.2 `fry doctor`

Each line is a check with ✓, ! or ✗, and a fix for anything not ✓:

- **Node:** the Node version against `engines`.
- **Fry:** its version and how it was installed (git checkout, release tarball or npm).
- **Config files:** whether the user and project config parse, and any unknown keys.
- **Data folder:** writable; the database opens; its schema version; FTS5 present.
- **Keys:** which providers have one (names only, never values), and whether the chosen model resolves.
- **Agents:** installed agents, and whether they look signed in, judged only by the agent's own `--version` or status output.
- **Sandbox:** bubblewrap present and a test command runs; user namespaces allowed.
- **Exec backend:** Docker reachable and the image present, or the SSH host reachable (`ssh -o BatchMode=yes <host> true`).
- **Gateway:** token set; running or not; approved users; jobs.
- **Terminal:** `TERM`, colours, size; the clipboard tool.

`--json` gives the checks as JSON. The exit code is 1 when any check is ✗. `/doctor` in the TUI shows the same.

### 6.3 `fry update`

`fry update` detects how Fry was installed:

| Installed from | `fry update` does |
|---|---|
| Git checkout | Shows, then runs on your OK: `git pull --ff-only`, `pnpm install`, `pnpm build` |
| Release tarball (`install.sh`) | Downloads the latest release and its `SHA256SUMS`, verifies them, unpacks next to the current version and switches the link. `fry update rollback` switches back |
| npm global | Shows `npm install -g fry-agent@latest` and runs it on your OK |

- **`fry update check`** only reports. (Subcommands rather than flags: `--check` already belongs to `fry delegate`.)
- **The update check on start** is off by default. With `"updates": { "check": true }`, Fry checks at most daily and prints one line when a newer version exists.

---

## 7. Install and releases

- **Packaging:** `scripts/package.mjs` builds the packages, then runs `pnpm --filter fry-agent deploy --prod` into a staging folder. That gives a self-contained folder with every dependency, the workspace packages included. It writes `fry-<version>.tar.gz` and `SHA256SUMS`.
  - Fry is plain JavaScript on Node ≥ 24.11 (`node:sqlite` is built in), so one tarball serves Linux and macOS.
- **`install.sh`:** POSIX `sh`.
  1. Checks for Node ≥ 24.11. If missing, it says how to install it, and does not install it itself.
  2. Downloads the release tarball and `SHA256SUMS` from GitHub Releases.
  3. Verifies the checksum.
  4. Unpacks to `~/.local/share/fry/app/<version>`.
  5. Links `~/.local/bin/fry`.
  6. Prints a PATH hint if needed.
  - Overrides: `FRY_VERSION`, `FRY_PREFIX` and `FRY_TARBALL` (a local file, for offline installs and tests).
  - No sudo; nothing outside the home folder.
- **One line:** `curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh`.
- **CI:** `.github/workflows/ci.yml` runs typecheck, tests and build on every push and pull request.
- **Releases:** `.github/workflows/release.yml` runs on a `v*` tag. It packages the build and creates a GitHub release with the tarball and checksums.
- **The version** comes from `packages/cli/package.json`, and `fry --version` prints it.

---

## 8. User documentation

`docs/user/`, written for someone who has never seen Fry:

| Page | Covers |
|---|---|
| `README.md` | What Fry is, install, first session, where to go next |
| `getting-started.md` | Install, first run, models and keys, the TUI in five minutes |
| `configuration.md` | Every config field, with type, default and an example; the project settings file; environment variables |
| `permissions-and-safety.md` | Modes (auto included), rules, hard floors, the sandbox, exec backends, trust, what Fry never does |
| `models-and-agents.md` | Providers, aliases, roles, fallback, agent backends, manager mode |
| `assistant.md` | Memory, search, Telegram, jobs, webhooks, profiles |
| `extending.md` | Skills, commands, agents, hooks, MCP, workflows, themes, keybindings, status line |
| `evals.md` | Running the task set and baselines, reading reports, replay, Terminal-Bench |
| `troubleshooting.md` | `fry doctor`, common errors and their fixes, where logs and data live |

The repository README stays short and links here.

---

## 9. Security review

**Two independent reviewers** (separate agents, each given the code and not this design's conclusions) read:

1. The sandbox, permission engine, hard floors, guardian, exec backends and checkpoints.
2. The gateway, pairing, approvals, webhooks, the extension, hook, MCP and skill loading, and workspace trust.

Each finding is checked by reproducing it, fixed with a test, and recorded in `docs/security-review-2026-12.md` with its severity and fix. Findings that are not fixed say why.

---

## 10. Checks

**Unit and end-to-end tests:**
- **Guardian, against a scripted model:**
  - allow, deny and ask;
  - a bad answer, then a timeout, both falling back to asking;
  - three blocks in a row falling back to asking;
  - the memo;
  - "ask" becoming deny when nobody can answer;
  - floors, deny rules and `ask` rules never reaching the guardian;
  - an injected "approved" comment in the command not changing the policy input.
- **Evals:**
  - the runner on a tiny scripted task, solved and unsolved;
  - result lines;
  - the report;
  - `--compare` flagging a regression;
  - parsing of Claude Code and opencode output fixtures.
- **Replay:**
  - a recorded session replays as "same";
  - a deliberately changed tool result is reported;
  - running out of recorded steps is reported as divergence.
- **Docker:** a real container from a local image: a command, a background job and its kill, network `none`, removal on close.
- **SSH:** a stand-in `ssh` command that runs locally, plus `rsync`. Checked: push and pull, a remote deletion that should apply, and one that must not.
- **Themes, keybindings, status line:**
  - each in the headless-terminal tests;
  - a bad theme file;
  - a conflicting binding;
  - a slow status-line script.
- **Doctor:** each check against a temp home, healthy and broken.
- **Packaging and install:**
  - package a tarball;
  - install it with `install.sh` from `FRY_TARBALL` into a temp prefix;
  - run `fry --version` and a demo reply from the installed copy.

**Done-when measurements:**
- **Time from install to first reply:** fresh temp `HOME`, local tarball, first-run picker, demo or installed agent.
- **The eval set:** with `agent/claude/haiku`, the one real model on the build machine, against Claude Code itself (`claude -p --model haiku`). This compares Fry's lean tool set with Claude Code's full one on the same model. Fry's own loop needs an API key; section 12 covers that.

---

## 11. Build order

1. **Auto mode and the guardian:** core and session, then TUI and gateway.
2. **Evals:** task set, runner, report, trajectory export, replay.
3. **Exec backends:** Docker, SSH. *(A helper builds this alongside, in new files plus the bash launcher.)*
4. **Themes, keybindings, status line.** *(A helper builds this alongside, in the TUI package.)*
5. **First run, doctor, update.**
6. **Packaging, install script, CI and release workflows.**
7. **User docs.**
8. **Security review, and fixes.**
9. **Measurements, result section, README.**

---

## 12. Moved to 6b

| Item | Why not now |
|---|---|
| A published Terminal-Bench result | Needs Terminal-Bench's harness installed, its task images pulled, and an API key for Fry's own loop. The adapter and instructions ship; the run is the user's call, with their key and cost |
| Beating Claude Code and opencode on tokens per solved task with Fry's own loop | Same: no API key on the build machine. The comparison that can be run is the agent-backend one in section 10 |
| npm publishing | Needs the user's npm account, and the workspace packages bundled or published. The release tarball covers installing |
| Homebrew, Windows, signed or single-file binaries | Each needs its own packaging and signing keys; Linux and macOS through the tarball come first |
| Remote file tools over SSH (no local copy) | Sync covers running commands remotely; editing remote-only files needs a file-system layer under every file tool |
| Guardian trained or tuned on real decisions | Needs logged decisions from real use first. `permission.reviewed` events collect them |
| Background auto-update | Rule 3: updates happen when the user runs `fry update` |
| "Allow for this session" on exec tools other than bash | `suggestRule` writes `bash(…)` for every exec tool, so the rule never matches `schedule` again. Found in the security review; harmless, but the button does nothing there |
| Running the Terminal-Bench adapter | It follows Harbor's installed-agent pattern but has not run; it needs Harbor, the task images and an API key |

---

## 13. What was built and how it was checked

**Sections 2 to 9 were built** as designed, with the differences listed below.

**Tests:** 1,100+ pass, about 320 more than before Phase 6:
- the guardian against a scripted model (14);
- evals, trajectories and replay (14);
- Docker against a real local image, and SSH through a stand-in `ssh` with real `rsync` (16);
- themes, keybindings and the status line (13);
- doctor, update and `install.sh` (9);
- the security review's regression tests: 228 for command parsing, 13 for core, 6 for the gateway.

`pnpm typecheck` and `pnpm build` are clean.

**Measured on the build machine:**

| What | Result |
|---|---|
| Release tarball | 23 MB, every dependency included; `node scripts/package.mjs` |
| Install from the local tarball (`FRY_TARBALL`, checksum checked) | 0.4 s |
| Install → welcome picker → choose Claude Code → first reply | 0.8 s to the picker, **5.4 s to the reply** (fresh `FRY_HOME`, pty) |
| Eval set, Fry on `agent/claude/haiku` | **10/10 solved**, 59.6k tokens and $0.0040 per solved task, median 10 s |
| Eval set, Claude Code on haiku (`claude -p --model haiku`) | 10/10 solved, 158k tokens and $0.0060 per solved task, median 11 s |

The eval run is `fry eval run -m agent/claude/haiku --runner fry --runner claude --mode full`. Fry ran in full mode, so commands were not sandboxed: the tasks are throwaway copies.

Both agents solved everything, so the task set does not yet separate them on success. It does on cost: on the same model, Fry used **62% fewer tokens and 33% less money per solved task**, because it gives Claude Code only its core tools. That is the agent-backend comparison. Fry's own loop with an API model is still unmeasured (section 12).

**In a real terminal (pty):**
- the welcome picker listed the four installed agents, and choosing one saved `"model"`;
- `/keys` listed the bindings and reported a bad action in `keybindings.json`;
- `/theme` previewed and saved `fry-light`;
- a status-line script's output appeared below the input;
- `/doctor` printed its checks;
- Shift+Tab to auto with only an agent model explained why auto acts like ask.

**Real `fry doctor`** on the user's machine: everything ✓ except an unset `TERM`.

**Replay:** a demo session replayed with 6 of 6 tool results the same.

**Security review:** 26 findings, all fixed or explained, with regression tests. See [security-review-2026-12.md](../security-review-2026-12.md). The reviewers' own reproductions were run again after the fixes, and the exploits they showed no longer work.

**Differences from the design**
- **Eval tasks live in `packages/cli/evals/`,** so the release tarball carries them.
- **Replay runs in auto-edit with the sandbox required,** not full mode. When the session ran in a git repository, the starting files are committed into a fresh repository, so `git status` matches a clean checkout.
- **`fry update check` and `fry update rollback`** are subcommands: `--check` already belongs to `fry delegate`.
- **The first-run picker** lists ready agents, providers that already have a key, Ollama, "Add an API key…" and the demo. It shows only when there is no config file, no remembered model and no `--model`, and is not shown again.
- **Added because of the security review:**
  - the config watch (project files that start programs, changed by a session, wait for `fry trust`);
  - an always-ask rule for writes to project config;
  - outside-path detection for read-only commands;
  - a guest mode ceiling and memory isolation in the gateway;
  - webhook replay protection.

**Not checked**
- **A download from GitHub Releases,** because no release has been published. `install.sh` and `fry update` were tested against local files and a stubbed GitHub API. The first `v0.1.0` tag will exercise the release workflow.
- **CI on GitHub Actions:** the workflows are written but have not run. Ubuntu runners need the AppArmor user-namespace setting the CI file applies.
- **Terminal-Bench:** the adapter has not run (section 12).
- **Fry's own loop with a real API model** in auto mode, with the guardian on a real model. The guardian is tested against scripted models; no API key was available, as in earlier phases.

