# Your own commands

A command is a Markdown file: `commands/explain.md` is `/explain`, and a folder is a prefix, so `commands/git/pr.md` is
`/git:pr`. The text of the file is a template. What you type after the name is filled in, and the result is sent to
the model.

## Settings at the top

Between two `---` lines, one `key: value` a line. All are optional.

| Key | What it does |
|---|---|
| `description` | Shown in the list of commands. Without it the first line of the text is shown |
| `argument-hint` | Shown after the name, such as `[number] [reviewer]` |
| `model` | The model that answers |

## Filling in what you typed

| In the template | Becomes |
|---|---|
| `$ARGUMENTS` | Everything typed after the name, without the spaces around it |
| `$1` to `$9` | One word of it. Quotes keep words together: in `/greet "Ada Lovelace" hi`, `$1` is `Ada Lovelace`. A word that was not typed is empty |
| `` !`command` `` | A note that asks the model to run the command. Fry does not run it itself, so the usual permission check applies |

- `$1` and `$ARGUMENTS` also work inside `` !`…` ``: `` !`gh pr view $1` `` asks for `gh pr view 12` after `/git:pr 12`.
- A template with neither `$ARGUMENTS` nor `$1` to `$9` gets what was typed at its end, after `Arguments:`.
- All this is about the template. What you typed is only ever text: it can hold `$1`, `$ARGUMENTS`, `` !`…` `` or any
  other sign, and arrives as it is.
