# Our numbers

What we measured ourselves, good or bad. All of it with **haiku**, the smallest Claude model, through a Claude sign-in, on one Linux computer, in December 2026. The samples are small. We have not compared Fry with other tools on these tasks, and larger models are not measured.

**Read this first:** the same version of Fry solved 19 of 27 attempts in one round and 13 of 27 in the next. A difference of a few attempts means nothing.

## Writing code

Small projects with hidden tests. "False done": Fry said it was done, and it was not.

| Tasks | Setting | Solved | False done | Cost | Time per attempt |
|---|---|---|---|---|---|
| 9 hard or typical, first round | As it comes | 19 of 27 | 8 | $0.22 | 36 s |
| The same, second round | As it comes | 13 of 27 | 14 | $0.20 | 33 s |
| The same, second round | With a second look (`quality: "review:15"`) | 23 of 27 | 4 | $0.35 | 61 s |
| 10 kept aside | As it comes | 24 of 30 | 6 | $0.40 | 66 s |
| 10 kept aside | With a second look | 26 of 30 | 4 | $0.67 | 120 s |

**What failed:** mostly cases that nobody thought of, while the project's own tests passed. Extra rules for good habits, quick checks and a profile for small models had no effect we can see, so they are off. [Details](../phases/phase-12-better-code.md#14-results).

## Helpers in the background

One small project whose work splits in two: 46 s on average (6 runs) instead of 73 s (5 runs), at the same cost. Two more runs are not in this: one took 77 s because the helpers ran one after another, and one locked up, which is fixed. On eight tasks that do not split it brought nothing. It is off by default. [Details](../phases/phase-14-subagents.md).

## Using apps

Eight small tasks in real windows on Linux, twice each, checked by code:

| | Solved | Tool calls | Time | Cost |
|---|---|---|---|---|
| Before Phase 15 | 12 of 16 | 147 | 292 s | $0.041 |
| Now | 14 of 16 | 87 | 197 s | $0.023 |

**What failed:** answering a mail as a draft, all four times. The model leaves "To" empty. **Where the gain is:** nearly all of it in one task, saving a file under a new name. The others take about as long as before. The same tasks on a Mac or Windows are not measured. [Details](../phases/phase-15-live-2.md#13-results).

Later the same day, one run each with the same model: a card dragged to another list (8 s), a number that shows only under the mouse (17 s), and a form (8 s). All three worked, for half a cent together. One run says that it can work, not how often.

**Not measured:** a Mac or Windows PC. There are eight tasks for each, and they have never been run.

## Measure it yourself

```bash
fry eval --set hard --repeat 3
```

[Evals](evals.md) has the rest. The tasks for apps run from a checkout: `node packages/live/evals/run.mjs`. On a Mac or Windows add `--here`: they then use your own screen, so leave it alone for some minutes. Both use your own plan or key.
