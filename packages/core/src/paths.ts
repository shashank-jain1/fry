import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where Fry keeps its files. FRY_HOME puts everything under one directory (used by tests
 * and portable installs); otherwise the XDG base directories are followed.
 */
export function fryPaths(env: NodeJS.ProcessEnv = process.env, profile: string | undefined = env.FRY_PROFILE): { config: string; data: string; db: string; profile?: string } {
  const name = profile && profile !== "default" ? checkProfile(profile) : undefined;
  const under = (dir: string) => (name ? join(dir, "profiles", name) : dir);
  if (env.FRY_HOME) {
    const root = under(env.FRY_HOME);
    return { config: root, data: root, db: join(root, "fry.db"), ...(name ? { profile: name } : {}) };
  }
  const home = homedir();
  const config = under(join(env.XDG_CONFIG_HOME || join(home, ".config"), "fry"));
  const data = under(join(env.XDG_DATA_HOME || join(home, ".local", "share"), "fry"));
  return { config, data, db: join(data, "fry.db"), ...(name ? { profile: name } : {}) };
}

/** Profile names (Phase 5 §9): lowercase letters, digits and dashes. */
export function checkProfile(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new Error(`"${name}" is not a profile name: use lowercase letters, digits and dashes.`);
  return name;
}

/** Profiles that exist, besides the default. */
export function listProfiles(env: NodeJS.ProcessEnv = process.env): string[] {
  const base = fryPaths(env, undefined).config;
  try {
    return readdirSync(join(base, "profiles"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^[a-z0-9][a-z0-9-]*$/.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}
