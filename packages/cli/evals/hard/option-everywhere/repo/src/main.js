import { basename, resolve as resolvePath } from "node:path";
import { parseArgs } from "./args.js";
import { openCache } from "./cache.js";
import { checkFile } from "./check.js";
import { readConfigFile } from "./config-file.js";
import { readEnv } from "./env.js";
import { UsageError } from "./errors.js";
import { help } from "./help.js";
import { report } from "./report.js";
import { resolve } from "./resolve.js";

export function main(argv, env, cwd, print = console.log, warn = console.error) {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      print(help);
      return 0;
    }
    const { options: file, overrides } = readConfigFile(cwd, args.config);
    const options = resolve({ file, overrides, env: readEnv(env), flags: args.options });
    if (args.printConfig) {
      for (const [key, from] of Object.entries(options.origin)) print(`${key} = ${options.run[key]} (${from})`);
      return 0;
    }
    if (!args.files.length) throw new UsageError("name at least one file");
    const cache = options.run.cache ? openCache(cwd, options.run.cacheLimit) : undefined;
    const results = args.files.map((f) => checkFile(resolvePath(cwd, f), options.forFile(basename(f)), cache));
    cache?.save();
    print(report(results, options.run.format));
    return results.some((r) => r.problems.length) ? 1 : 0;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    warn(`linecheck: ${error.message}`);
    return 2;
  }
}
