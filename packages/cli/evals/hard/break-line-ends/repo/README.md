# Pocket editor

A small text editor for the terminal: look at a file, search in it, change lines, and hand the change on as a patch.

| File | What it does |
|---|---|
| `src/lines.js` | Takes text apart into lines and puts it together again |
| `src/viewer.js` | A page of a file, with line numbers |
| `src/search.js` | Finds a pattern in files |
| `src/document.js` | A file that is being changed: lines are replaced, added and removed, and it is saved |
| `src/patch.js` | The difference between two versions, as `git apply` takes it |
| `src/stats.js` | The counts in the status line |

What users can rely on is in [docs/promises.md](docs/promises.md).
