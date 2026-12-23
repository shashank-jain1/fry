# People and the store

Everything is kept in one key-value store. Six server processes work with it, and so do the import that runs every
night and the tools of the support team. None of them hears of what another one writes.

- **A change counts from the next request on, on every server.** That holds for a new name, and above all for a block:
  someone who was blocked is signed out with their next click, not some minutes later.
- **What `getUser` gives is the caller's own.** It is a fresh copy, and several callers fill in or take out fields before
  they pass it on.
- **An anonymous comment stays anonymous.** Nothing that is sent to a reader who is not a moderator says who wrote it:
  no name, no picture, no id. The same person's other comments carry their name as usual.
- When two accounts are merged, the old one only holds `mergedInto`, the id of the other. Whoever asks for the old one
  gets the other.
- A person can delete their account. Their comments stay, by "Deleted user".
