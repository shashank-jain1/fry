# What users can rely on

**Saving changes only what was changed.** Every byte of a line that was not touched is written back as it was read. That
holds for files with Windows line ends, for files with both kinds, and for a last line without any. A line that is
replaced keeps its own line end; a line that is added gets that of the line before it (of the line after it, when it
is the first).

**A patch applies.** `git apply` compares bytes: a patch holds the lines exactly as they are in the file. The carriage
return of a Windows line end is part of that line.

**The viewer hides nothing.** Signs that cannot be seen are shown: a tab as spaces, any other control character as `^`
and a letter. People look at a file here to find out what is wrong with it.

**A search result can be jumped to.** `offset` is the place of the match in the text of the file, counted in UTF-16
units from 0, so that `text.slice(offset, offset + match.length)` is the match.

**The counts are those of the file.** The status line shows the lines, and the characters as they are on the disk, line
ends included.
