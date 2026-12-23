export const help = `linecheck [options] <file>...

  --max-line-length <n>    longest line allowed (100)
  --tabs <allow|error>     whether tabs are allowed (error)
  --max-file-size <size>   skip files larger than this (no limit)
  --format <text|json>     how the result is printed (text)
  --cache                  remember results in .linecheck-cache.json
  --cache-limit <size>     start the cache again when it gets larger (5mb)
  --config <file>          use this config file
  --print-config           show every option, its value and where it comes from
  --help                   show this
`;
