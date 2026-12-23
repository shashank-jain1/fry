# Contributing

## Renaming something users see

1. **One word everywhere.** The command, the option, the search word, the template
   placeholder, the messages, the keys in the saved data and in exports, and the docs
   all use the same new word.
2. **What people type keeps working.** Scripts call jotter. An old command, option, search
   word or placeholder does the same as the new one until the next major version, and
   prints one line on stderr that names the new one. Nothing extra goes to stdout.
3. **Saved data is always in the current words.** Raise the version in
   `src/migrations/index.js` and add a step. Files of every older version can be opened
   and imported for good. A migration changes what we wrote (keys, saved searches, the
   saved template), never what the user wrote (titles, texts, names, tags).
4. Do not change a step that was released: people's files went through it.
