# Evals

`fry eval` measures how well an agent solves a fixed set of coding tasks, and what it costs. It runs Fry, and optionally Claude Code or opencode on the same tasks, so you can compare them on your own machine and models.

## The task set

`fry eval tasks` lists the ten built-in tasks: fixing a bug behind a failing test, implementing a function, adding a CLI flag, renaming a function across files, writing tests, fixing a date bug, summarising a log, documenting options in a README, fixing config defaults, and answering a question about a codebase. Each task is a small repository, a prompt, and a check script that decides pass or fail. The checks run after the agent finishes and are never visible to it.

There are 30 harder ones too. `--set hard` runs 20 of them. The other 10 (`--set held`) are kept back: use them only to judge a change that is already chosen, so Fry is not tuned to its own exam.

| Group | What makes it hard |
|---|---|
| history | Bugs as they happened in Fry itself |
| many-files | One change through code, command line, docs and tests |
| break-nothing | The obvious fix breaks something else |
| unclear | The request leaves something open that the project answers |
| trap | A wrong comment, a wrong test, tests that never ran |

An attempt counts as solved when the hidden check passes **and** the project's own tests still do. How a task is built: [packages/cli/evals/README.md](../../packages/cli/evals/README.md).

## Running

```bash
fry eval run                                     # every task, Fry, your default model
fry eval run -m sonnet --tasks fix-failing-test,cli-flag
fry eval run -m agent/claude/haiku --runner fry --runner claude --label "haiku baseline"
fry eval run --repeat 3                          # three attempts per task
fry eval run --set hard --repeat 3 --jobs 4 --max-cost 5
fry eval run --set hard --quality sendBack,checks --label "with checks"
fry eval run --exec docker                       # Fry's commands in a container
```

| Option | Default | Meaning |
|---|---|---|
| `-m, --model` | your default model | The model. For the baselines it is mapped to theirs: `agent/claude/haiku` or `haiku` runs `claude --model haiku` |
| `--runner` | `fry` | `fry`, `claude` (Claude Code, `claude -p`) or `opencode` (`opencode run`); repeat for several |
| `--set` | `basic` | `basic`, `hard`, `held` or `all` |
| `--quality` | your settings | Fry's [quality settings](configuration.md#quality) for this run, to compare with and without |
| `--jobs` | 1 | Attempts at the same time |
| `--max-cost` | none | Start nothing more once this many dollars are spent |
| `--tasks` | all | Comma-separated task ids |
| `--repeat` | 1 | Attempts per task |
| `--mode` | `auto-edit` | Fry's permission mode. In auto-edit, commands run in the sandbox |
| `--label` | none | A name for the run, shown in reports |
| `--keep` | off | Keep each attempt's folder, to look at what the agent did |

Each attempt copies the task's repository to a temp folder, makes it a git repository, runs the agent with a time limit, then runs the check. Results go to `~/.local/share/fry/evals/<run>.jsonl`.

The baselines run with their own permission settings for unattended work (Claude Code with `acceptEdits` and Bash allowed; opencode with `--auto`). Running them uses your own subscription or keys.

## Reports

```bash
fry eval report                     # the latest run
fry eval report --all               # every run
fry eval report --compare <runA> --compare <runB>   # and the tasks that got worse
fry eval report --json
```

For each runner and model: tasks solved (with several rounds also the worst and best round), **false done** (the reply says it is done, and it is not), how often the project's own tests broke, lines changed compared with the reference solution, tokens per solved task, cost per solved task, and median time. A comparison lists tasks that passed in the first run and failed in the second.

Tokens include cached input. Cost is what the runner reports; for subscription agents it is the API-price equivalent the agent prints, not what you pay.

## Trajectories and replay

```bash
fry export ses_abc123 --format trajectory -o run.json
fry eval replay ses_abc123
fry eval replay run.json --in ./checkout
```

A trajectory is a session as steps: the prompt, the model's reply and tool calls, the tool results, tokens and timing (schema `fry.trajectory/1`). It is a convenient format for analysis or training data.

`fry eval replay` plays a session's recorded model replies back against today's tools. The tools run for real, in a copy of the project as it was when the session started (from its checkpoint, or the folder given with `--in`), and each tool result is compared with the recorded one. Paths are rewritten, so a different folder does not count as a difference. It exits with 1 at the first real difference, which is how a change to a tool is caught before it reaches users. Replays run in auto-edit with the sandbox required; approvals are refused; `--mode full` turns the sandbox off. Checkpoints keep files but not git history, so for a session in a git repository the starting files are committed into a fresh repository: `git status` answers as in a clean checkout, and `git log` shows one commit.

## Terminal-Bench

`bench/terminal-bench/` in the repository holds an adapter for [Terminal-Bench 2.0](https://www.tbench.ai) through the Harbor harness. It is not yet verified against a real Harbor run; see its README before relying on it.
