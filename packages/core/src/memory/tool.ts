import { type Tool, ToolError } from "../tools/types.js";
import { MemoryError, type MemoryTarget } from "./store.js";

interface Args {
  action: "add" | "replace" | "remove" | "read";
  target?: MemoryTarget;
  text?: string;
  old?: string;
  detail?: string;
  name?: string;
}

/**
 * Saves what should outlast the session (Phase 5 §2.4). Writes only Fry's own memory files,
 * never the workspace, so it needs no permission; what it saves is checked and shown.
 */
export const memoryTool: Tool<Args> = {
  name: "memory",
  offer: "agents",
  kind: "meta",
  description: [
    "Remember things across sessions. The <memory> block shows what was saved before this session started; changes you make now apply from the next session.",
    "Save when the user states a lasting fact or preference, corrects you, or asks you to remember something; or after a hard-won finding about a project. Do not save one-off details, things already saved, or secrets.",
    'target: "user" (USER.md: who the user is, how they like to work), "memory" (MEMORY.md: notes and facts; the default), "project" (this folder only).',
    "action: add (text = one short line; add detail for a long fact, which gets its own file listed in MEMORY.md), replace (old = unique part of the entry, text = new line), remove (old), read (name = a fact file listed in MEMORY.md).",
    "Prefer replace over adding a near-duplicate.",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "replace", "remove", "read"] },
      target: { type: "string", enum: ["user", "memory", "project"] },
      text: { type: "string", description: "The entry: one line" },
      old: { type: "string", description: "For replace and remove: a unique part of the existing entry" },
      detail: { type: "string", description: "For add: a longer body, saved as its own fact file" },
      name: { type: "string", description: "For read: the fact file's name" },
    },
    required: ["action"],
  },
  describe(args, state) {
    const target = args.target ?? "memory";
    const what = args.action === "read" ? `read ${args.name ?? ""}` : `${args.action} ${target}`;
    if (args.action !== "read" && state.services?.memoryWrites === "ask") {
      const text = (args.text ?? args.old ?? "").slice(0, 200);
      return { subject: `${what} ${text}`, paths: [], title: `Update memory (${target}): ${text}`, permission: "exec" };
    }
    return { subject: what, paths: [], title: args.action === "read" ? `Read memory file ${args.name ?? ""}` : `Update memory (${target})` };
  },
  async execute(args, ctx) {
    const memory = ctx.state.services?.memory;
    if (!memory) throw new ToolError("Memory is not available in this session.");
    const target = args.target ?? "memory";
    try {
      switch (args.action) {
        case "add": {
          if (!args.text) throw new ToolError("add needs text.");
          const content = memory.add(target, args.text, args.detail);
          return { content, details: { memory: { action: "add", target, text: args.text } } };
        }
        case "replace": {
          if (!args.old || !args.text) throw new ToolError("replace needs old and text.");
          const content = memory.replace(target, args.old, args.text);
          return { content, details: { memory: { action: "replace", target, text: args.text } } };
        }
        case "remove": {
          if (!args.old) throw new ToolError("remove needs old.");
          const content = memory.remove(target, args.old);
          return { content, details: { memory: { action: "remove", target } } };
        }
        case "read": {
          if (!args.name) throw new ToolError("read needs name.");
          return { content: memory.readFact(args.name) };
        }
        default:
          throw new ToolError(`Unknown action "${String(args.action)}". Use add, replace, remove or read.`);
      }
    } catch (error) {
      if (error instanceof MemoryError) throw new ToolError(error.message);
      throw error;
    }
  },
};
