import { UsageError } from "./errors.js";

const VALUES = {
  "--max-line-length": "maxLineLength",
  "--tabs": "tabs",
  "--max-file-size": "maxFileSize",
  "--format": "format",
  "--cache-limit": "cacheLimit",
};

/** `--flag value` and `--flag=value`. Everything else that starts with "-" is a mistake. */
export function parseArgs(argv) {
  const out = { options: {}, files: [], config: undefined, help: false, printConfig: false };
  const rest = [...argv];
  while (rest.length) {
    const arg = rest.shift();
    if (!arg.startsWith("-")) {
      out.files.push(arg);
      continue;
    }
    const [flag, inline] = arg.split(/=(.*)/s);
    const value = () => {
      const v = inline ?? rest.shift();
      if (v === undefined) throw new UsageError(`${flag} needs a value`);
      return v;
    };
    if (flag === "--help") out.help = true;
    else if (flag === "--print-config") out.printConfig = true;
    else if (flag === "--cache") out.options.cache = true;
    else if (flag === "--config") out.config = value();
    else if (Object.hasOwn(VALUES, flag)) out.options[VALUES[flag]] = value();
    else throw new UsageError(`unknown option ${flag}`);
  }
  return out;
}
