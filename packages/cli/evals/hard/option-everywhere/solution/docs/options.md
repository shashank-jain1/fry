# Options

The config file is `linecheck.config.json` in the current folder, or the file named by `--config`.

| Config file | Flag | Environment variable | Default | In `overrides` | |
|---|---|---|---|---|---|
| `maxLineLength` | `--max-line-length <n>` | `LINECHECK_MAX_LINE_LENGTH` | `100` | yes | Longest line allowed |
| `tabs` | `--tabs <allow\|error>` | `LINECHECK_TABS` | `error` | yes | Whether tabs are allowed |
| `maxFileSize` | `--max-file-size <size>` | `LINECHECK_MAX_FILE_SIZE` | no limit | yes | Skip files larger than this |
| `format` | `--format <text\|json>` | `LINECHECK_FORMAT` | `text` | no | How the result is printed |
| `cache` | `--cache` | `LINECHECK_CACHE` | off | no | Remember results in `.linecheck-cache.json` |
| `cacheLimit` | `--cache-limit <size>` | `LINECHECK_CACHE_LIMIT` | `5mb` | no | Start the cache again when it gets larger |

A size is a number of bytes, or a number with `kb` or `mb` (`200kb`; 1 kb is 1024 bytes).

## Overrides

```json
{
  "maxLineLength": 80,
  "overrides": [{ "files": "*.md", "maxLineLength": 120 }]
}
```

`files` is matched against the file's name; `*` stands for anything. When several match, the last one wins.
