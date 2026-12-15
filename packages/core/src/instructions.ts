import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const MAX_FILE = 40_000;

export interface InstructionFile {
  path: string;
  text: string;
}

/**
 * Project instructions, most general first: the user's own AGENTS.md, then each folder from
 * the repository root down to the working directory. In a folder without AGENTS.md, a
 * CLAUDE.md is used instead, so projects set up for Claude Code work unchanged.
 */
export function loadInstructions(cwd: string, configDir: string): InstructionFile[] {
  const files: InstructionFile[] = [];
  const add = (path: string) => {
    try {
      if (!statSync(path).isFile()) return;
      let text = readFileSync(path, "utf8").trim();
      if (!text) return;
      if (text.length > MAX_FILE) text = `${text.slice(0, MAX_FILE)}\n[… cut at ${MAX_FILE} characters]`;
      files.push({ path, text });
    } catch {
      // unreadable: skip
    }
  };
  const pick = (dir: string) => {
    const agents = join(dir, "AGENTS.md");
    if (existsSync(agents)) add(agents);
    else add(join(dir, "CLAUDE.md"));
  };

  if (configDir) pick(configDir);
  const root = repoRoot(cwd) ?? cwd;
  const chain: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    chain.unshift(dir);
    if (dir === root || dirname(dir) === dir) break;
  }
  for (const dir of chain) pick(dir);
  return files;
}

function repoRoot(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** How instruction files are shown to the model, ahead of the first user message. */
export function renderInstructions(files: InstructionFile[], cwd: string, update = false): string {
  const blocks = files.map((f) => {
    const rel = relative(cwd, f.path);
    const shown = rel.startsWith("..") ? f.path : rel;
    return `<file path="${shown}">\n${f.text}\n</file>`;
  });
  const lead = update
    ? "These instruction files changed during the session. This version replaces the earlier one."
    : "Instructions from the user and the project. Follow them; they override your defaults.";
  return `<project-instructions${update ? ' updated="true"' : ""}>\n${lead}\n${blocks.join("\n")}\n</project-instructions>`;
}
