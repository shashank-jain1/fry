#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { ConfigError, parseConfig } from "./config.js";
import { createRunner } from "./runner.js";
import { watchFolder } from "./watcher.js";

try {
  const config = parseConfig(readFileSync(process.argv[2] ?? "hookd.json", "utf8"));
  const runner = createRunner(config);
  let queue = runner.run("start");
  watchFolder(config, (event) => {
    queue = queue.then(() => runner.run(event));
  });
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(`hookd: ${error.message}`);
  process.exitCode = 2;
}
