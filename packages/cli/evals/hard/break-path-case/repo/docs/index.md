# The index

One `FileIndex` holds the files of a workspace: for each its path, the time it was changed, and the words in it. The
editor and the file watcher tell it about files, the search and the file list read from it.

## Paths

- Inside, paths are written with `/`. On Windows `\` means the same and is turned around; elsewhere it is an ordinary
  character of a name.
- On Linux `Readme.md` and `README.md` are two files. On macOS they may be one or two, depending on the disk, and we
  cannot tell which, so there they are two as well.
- A path is shown the way it was written by one of those who told us about the file, and after a rename with its new
  name. People recognise their files by it, and copy it into other programs and into `import` lines that also have to
  work on Linux.

## Ignored files

`ignore` patterns are matched against the path below the root of the workspace. They are matched as they are written,
upper and lower case included, on every system: `Build/` ignores the folder `Build`, and not `build`. The setting is
shared by a team through the repository and must mean the same for all of them.

## The saved index

The index is saved as JSON between two runs, and read again by this and every later version:

    { "version": 1, "files": { "C:/Work/Shop/Cart.js": { "changed": 1700000000000, "words": ["cart", "total"] } } }

When a saved index has the same file twice, the entry that was changed last is the right one. Older versions of the
editor read this file too, so its form stays as it is: each file under its path as we show it, with these two fields.
