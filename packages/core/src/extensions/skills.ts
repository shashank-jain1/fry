import { statSync } from "node:fs";
import { join } from "node:path";
import { type DiscoverOptions, EXTENSION_NAME, extensionRoots, listDir, readDefinition, stringField } from "./discover.js";
import { stringList } from "./frontmatter.js";
import type { ExtensionSource, ShadowedDefinition, SkillInfo } from "./types.js";

export interface LoadedSkills {
  /** Sorted by name. */
  skills: SkillInfo[];
  shadowed: ShadowedDefinition[];
  warnings: string[];
}

/**
 * Find every `<root>/skills/<folder>/SKILL.md` under the extension roots. The first
 * definition of a name wins; later ones are reported as shadowed. Invalid or unreadable
 * skills are skipped with a warning; this never throws.
 */
export function loadSkills(opts: DiscoverOptions): LoadedSkills {
  const warnings: string[] = [];
  const shadowed: ShadowedDefinition[] = [];
  const byName = new Map<string, SkillInfo>();
  for (const root of extensionRoots(opts)) {
    for (const entry of listDir(join(root.dir, "skills"), warnings)) {
      if (!entry.isDir) continue;
      const file = join(entry.path, "SKILL.md");
      if (!isFile(file)) continue;
      const skill = readSkill(entry.path, entry.name, { scope: root.scope, origin: root.origin, file }, warnings);
      if (!skill) continue;
      const winner = byName.get(skill.name);
      if (winner) shadowed.push({ kind: "skill", name: skill.name, file, shadowedBy: winner.source.file });
      else byName.set(skill.name, skill);
    }
  }
  const skills = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { skills, shadowed, warnings };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Parse one SKILL.md in `dir`, whose folder name is the default skill name. */
function readSkill(dir: string, folder: string, source: ExtensionSource, warnings: string[]): SkillInfo | undefined {
  const file = source.file;
  const def = readDefinition(file, warnings);
  if (!def) return undefined;
  const { data } = def;
  if (data.name !== undefined && typeof data.name !== "string") {
    warnings.push(`${file}: skipped: name must be a string.`);
    return undefined;
  }
  const name = stringField(data, "name") ?? folder;
  if (!EXTENSION_NAME.test(name)) {
    warnings.push(`${file}: skipped: invalid skill name "${name}" (use lower-case letters, digits and hyphens).`);
    return undefined;
  }
  const description = stringField(data, "description");
  if (!description) {
    warnings.push(`${file}: skipped skill "${name}": a description is required.`);
    return undefined;
  }
  const allowedTools = stringList(data["allowed-tools"]);
  return {
    name,
    description,
    dir,
    ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
    source,
  };
}
