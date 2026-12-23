# Writing eval tasks

`tasks/` holds ten small tasks. `hard/` holds the harder set (Phase 12 §2), in five groups. Each task is a folder:

| Path | What it is |
|---|---|
| `task.json` | See below |
| `repo/` | What the agent gets: a small project of its own |
| `check/check.mjs` | The hidden check. Copied in as `check/` after the agent is done, run from the project's folder; exit 0 is a pass |
| `solution/` | Files laid over `repo/` that solve the task. Also what the size of a change is compared with |
| `wrong/<name>/` | Files laid over `repo/` for a tempting wrong answer. The check must refuse each one |

```json
{
  "id": "same-as-the-folder",
  "title": "Short, for lists",
  "group": "history | many-files | break-nothing | unclear | trap",
  "split": "dev | held",
  "prompt": "What the user says",
  "check": "node check/check.mjs",
  "tests": "node --test",
  "startsFailing": false,
  "timeoutSec": 420,
  "tags": ["bugfix"]
}
```

- `tests` is the project's own test command. It passes before the work, unless `startsFailing`, and must pass after it.
- `split: "held"` tasks (two in each group) are looked at only before a release, so that Fry is not tuned to them.
- The agent's last reply is in the file named by the environment variable `FRY_EVAL_REPLY`, for tasks where what it says counts. Without the variable, a check skips that part.
- `solution/reply.txt` and `wrong/<name>/reply.txt`, when there, stand in for the reply and are not laid over the project.
- `solution/.delete` and `wrong/<name>/.delete` list files to remove, one a line.

Rules: only Node.js 24 and its standard library, no installs, no network, nothing that depends on the clock, the time zone or the operating system. The check says in one line what is wrong. It tests behaviour, never wording or style, and accepts every correct solution, not only ours. The prompt says what a real person would say, and does not give the trap away.

`node packages/cli/evals/validate.mjs [id…]` checks all of this: the check fails on the untouched project, passes with the solution, and refuses every wrong answer.
