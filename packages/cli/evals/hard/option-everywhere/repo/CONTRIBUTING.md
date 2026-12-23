# Contributing

Run `npm test` before you send a change.

## Options

An option has one name in camelCase (`maxLineLength`). From it follow the flag
(`--max-line-length`) and the environment variable (`LINECHECK_MAX_LINE_LENGTH`).
The strongest wins: flag, environment variable, `overrides` in the config file,
the rest of the config file, default.

- An option that is about a single file can also be set in `overrides`. An option
  about the whole run (`format`, `cache`, `cacheLimit`) cannot.
- A value that makes no sense is an error with exit code 2, wherever it came from.
- Users find options in `--help`, in `docs/options.md` and by pressing Tab in their
  shell. An option that is missing in one of them gets reported as a bug.
