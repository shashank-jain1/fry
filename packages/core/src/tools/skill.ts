import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseFrontmatter } from "../extensions/frontmatter.js";
import type { SkillInfo } from "../extensions/types.js";
import { type AnyTool, type Tool, ToolError } from "./types.js";

interface Args {
  name: string;
}

const INTRO =
  "Load a skill: a folder of instructions, and often scripts or reference files, for one kind of task. When the task matches a skill below, load it before starting and follow what it says.";

/** Longest result (in characters, about 16k tokens) returned whole; longer ones are spilled to a file. */
const MAX_CHARS = 64_000;

/**
 * The skill tool, listing every skill by name and summary. Fixed for the life of a session:
 * the listing is part of the prompt prefix. Calling it returns the skill's SKILL.md body,
 * read again at call time, after the skill's folder so relative references resolve.
 */
export function createSkillTool(skills: readonly SkillInfo[]): AnyTool {
  const byName = new Map(skills.map((s) => [s.name, s]));
  const listing = skills.map((s) => `\n- ${s.name}: ${summary(s.description)}`).join("");
  const tool: Tool<Args> = {
    name: "skill",
    kind: "read",
    description: `${INTRO}${listing}`,
    parameters: {
      type: "object",
      properties: { name: { type: "string", enum: skills.map((s) => s.name), description: "The skill to load" } },
      required: ["name"],
    },
    // Skills live outside the workspace on purpose; no paths, so no outside-workspace prompt.
    describe: (args) => ({ subject: args.name, paths: [], title: `Skill: ${args.name}` }),
    async execute(args, ctx) {
      const skill = byName.get(args.name);
      if (!skill) throw new ToolError(`There is no skill named "${args.name}". Available: ${[...byName.keys()].join(", ") || "none"}.`);
      const body = skill.body ?? (await readBody(skill));
      const content = skill.dir ? `Base directory for this skill: ${skill.dir}\n\n${body}` : body;
      const fitted = ctx.state.spill.fit(content, MAX_CHARS, `skill-${skill.name}`);
      return { content: fitted.text, details: { name: skill.name, dir: skill.dir } };
    },
  };
  return tool;
}

/** A description on one line, at most 200 characters. */
function summary(description: string): string {
  const line = description.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

async function readBody(skill: SkillInfo): Promise<string> {
  const file = join(skill.dir, "SKILL.md");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new ToolError(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return parseFrontmatter(text).body.trim();
  } catch (error) {
    throw new ToolError(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
