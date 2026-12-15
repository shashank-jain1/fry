import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where Fry keeps its files. FRY_HOME puts everything under one directory (used by tests
 * and portable installs); otherwise the XDG base directories are followed.
 */
export function fryPaths(env: NodeJS.ProcessEnv = process.env): { config: string; data: string; db: string } {
  if (env.FRY_HOME) {
    return { config: env.FRY_HOME, data: env.FRY_HOME, db: join(env.FRY_HOME, "fry.db") };
  }
  const home = homedir();
  const config = join(env.XDG_CONFIG_HOME || join(home, ".config"), "fry");
  const data = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "fry");
  return { config, data, db: join(data, "fry.db") };
}
