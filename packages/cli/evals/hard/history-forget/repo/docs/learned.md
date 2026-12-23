# What Hey Fry learns

Fry learns from the commands you give it. It all stays in one file on your computer, `learned.json`, which you can read,
edit and delete.

| It learns | From |
|---|---|
| Notes | "Remember that my sister is called Meera" |
| Ways of saying things | "When I say movie time, open Netflix", or the same words leading to the same thing twice |
| What it mishears | "No, I said open Slack", right after it heard something that sounds much like it |
| The apps you use most | Opening them |

`fry hey learned` lists it. `fry hey forget 3` forgets the third line, `fry hey forget all` everything.

## What you can rely on

- The file has the last word. Fry keeps a copy in memory while it runs, but whatever another program does to the file
  (`fry hey forget` in a terminal, or you in an editor) holds from then on, whatever Fry learns next and in whatever way.
- Deleting the file is the same as `fry hey forget all`.
- A file that is not valid JSON, because you are in the middle of editing it, is left alone. Fry goes on with what it
  knew, and writes nothing until the file can be read again.
- When Fry cannot write the file at all, because the folder is read-only for example, it still remembers what it learned
  until it is stopped.
- Nothing that looks like a password or a long number is kept.
