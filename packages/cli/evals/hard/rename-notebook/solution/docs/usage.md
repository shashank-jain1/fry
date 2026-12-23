# Using jotter

Notes are kept in the file named by `JOTTER_DATA` (`jotter.json` in the current folder of your shell if it is not set).

| Command | |
|---|---|
| `jotter notebook add <name>` | Make a notebook |
| `jotter notebook list` | List the notebooks with the number of notes |
| `jotter notebook remove <name>` | Remove an empty notebook |
| `jotter add <title> --notebook <name> [--text <text>] [--tag <tag>]` | Add a note |
| `jotter list [--notebook <name>]` | List notes |
| `jotter search <words>` | Search, see below |
| `jotter search --save <name> <words>` | Save a search |
| `jotter saved <name>` | Run a saved search |
| `jotter template [<text>]` | Show or set how a note is printed |
| `jotter export [--format json\|csv]` | Print everything |
| `jotter import <file>` | Add what is in a JSON export |

## Searching

Words are looked for in the title and the text. `notebook:Work` finds notes in one notebook,
`tag:phone` notes with a tag. Quotes keep words together: `notebook:"My ideas"`, `"next week"`.

## Templates

`{{title}}`, `{{notebook}}` and `{{tags}}` are replaced. The template at the start is `{{notebook}}: {{title}}`.

Notebooks were called folders before 4.2. `jotter folder`, `--folder`, `folder:` and `{{folder}}` still work until version 5.
