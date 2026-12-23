# Limits

| | |
|---|---|
| Size of a file | 100 bytes for now, we are small |
| Name of a file | 1 to 40 characters, no `/` |
| Uploads | 5 for each person in any 24 hours |

What holds for every limit, those we have and those to come:

- Whoever runs into one gets an `AppError`; too much of something is `too_many` (429 in the API). A file or name that
  is not good is `invalid` (400).
- **A request is done as a whole or not at all.** If one of the files of a form cannot be taken, none is.
- Only what worked counts. An attempt that failed uses up nothing.
- What counts is what was done, not what is left of it: deleting something gives nothing back.
- A limit holds also when someone starts many things at once.

An **upload** is a file that a person adds to their files, in whichever way; putting a new version in the place of a file
is one too. Profile pictures are not uploads, and neither is what we put there ourselves.
