# What the model is shown

A session is a log of events that only ever grows. What the model is shown is worked out from it before every call
(`src/view.js`), so nothing is lost when something is hidden or cleared.

| Event | What it does |
|---|---|
| `conversation.rewound` | Hides everything after `toSeq` and before itself |
| `conversation.restored` | Shows a hidden range again |
| `context.compacted` | A summary takes the place of everything before `firstKeptSeq` |
| `context.pruned` | The results of these calls are replaced by a one-line placeholder |

## Clearing tool output

`planPrune` (`src/prune.js`) chooses the results to clear. It changes nothing itself: the session records a
`context.pruned` event when the plan is worth it.

- Old output goes first. Counted from the newest, `protectTokens` of tool output stay; the result that crosses that
  line still stays.
- Results shorter than 1,000 characters stay where they are: a placeholder saves next to nothing.
- When a whole file was read, earlier reads of the same file, whole or in part, say nothing new. They are cleared even
  among the newest output, and do not count towards `protectTokens`.
- Only a result that holds the whole file does that. A look at some of its lines (`offset` or `limit`) does not, nor
  does a read that has not come back yet. A read that failed is no read at all here, but output like any other.
- Only what the model is shown counts, in every respect. A result that was rewound, summarised or cleared already is
  not in the plan, and has no say in what else is.
- `freedTokens` is how much smaller the conversation gets, so that the session can weigh it against the cost of a
  cold cache. The placeholders that come instead are part of that sum.
