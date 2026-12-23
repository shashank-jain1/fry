# Using jotter

Notes are kept in the file named by `JOTTER_DATA` (`jotter.json` in the current folder of your shell if it is not set).

| Command | |
|---|---|
| `jotter folder add <name>` | Make a folder |
| `jotter folder list` | List the folders with the number of notes |
| `jotter folder remove <name>` | Remove an empty folder |
| `jotter add <title> --folder <name> [--text <text>] [--tag <tag>]` | Add a note |
| `jotter list [--folder <name>]` | List notes |
| `jotter search <words>` | Search, see below |
| `jotter search --save <name> <words>` | Save a search |
| `jotter saved <name>` | Run a saved search |
| `jotter template [<text>]` | Show or set how a note is printed |
| `jotter export [--format json\|csv]` | Print everything |
| `jotter import <file>` | Add what is in a JSON export |

## Searching

Words are looked for in the title and the text. `folder:Work` finds notes in one folder,
`tag:phone` notes with a tag. Quotes keep words together: `folder:"My ideas"`, `"next week"`.

## Templates

`{{title}}`, `{{folder}}` and `{{tags}}` are replaced. The template at the start is `{{folder}}: {{title}}`.
