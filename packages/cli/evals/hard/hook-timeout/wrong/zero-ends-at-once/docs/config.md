# The config file

```json
{
  "folder": "content",
  "pollInterval": 2,
  "hookDefaults": { "onFailure": "continue" },
  "hooks": [
    { "on": "change", "run": "npm run build", "onFailure": "stop" },
    { "on": "start", "run": "npm ci", "retries": 2 }
  ]
}
```

| | |
|---|---|
| `folder` | What to watch |
| `pollInterval` | How often to look, 1 if not given |
| `debounceMs` | How long it has to be quiet before hooks run, 200 if not given |
| `hooks` | What to run, one after the other in this order |
| `hookDefaults` | Settings for all hooks that do not have their own |

A hook:

| | |
|---|---|
| `on` | `start`, `change` or `remove` |
| `run` | The command |
| `onFailure` | `continue` (if not given) or `stop`: whether the hooks after it still run |
| `retries` | How often to try again after a failure, 0 if not given |
| `timeout` | How long one try may take, in seconds. It is ended then, and counts as failed. No limit if not given |

`hookDefaults` can have every setting of a hook but `on` and `run`.

Each try of a hook is a run of its own: it starts from nothing, gets everything the hook is allowed, and has its own line in the
log.

## Conventions

- Lengths of time are in seconds, and may be fractions. `debounceMs` is from before we agreed on that; its name says what
  it is in, and there will be no more of its kind.
- 0 for a limit or a waiting time turns it off.
- Whoever updates and leaves the config alone sees no difference: a new setting does nothing until it is set.
- A mistake in the file is told when hookd starts, with the place (`hooks[1].retries`), not when the hook runs.
