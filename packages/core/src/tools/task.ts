import type { AgentDefinition } from "../extensions/types.js";
import { type Tool, ToolError } from "./types.js";

interface Args {
  description: string;
  prompt: string;
  agent?: string;
  fork?: boolean;
}

const BASE_DESCRIPTION =
  'Hand a self-contained job to a subagent with its own context; only its final answer comes back. "explore" (default) can only read and search, and several run in parallel: use it for broad searches. "general" can edit and run commands, one at a time. fork: true starts it with this conversation so far, which is cheap and gives it the background. The prompt must say exactly what to do and what to return.';

/** The task tool, offering explore, general and any custom agents. Fixed for the life of a session. */
export function createTaskTool(agents: readonly AgentDefinition[] = []): Tool<Args> {
  const names = ["explore", "general", ...agents.map((a) => a.name)];
  const listing = agents.map((a) => `\n- ${a.name}: ${a.description.replace(/\s+/g, " ").trim().slice(0, 200)}`).join("");
  const readOnly = new Set(["explore", ...agents.filter((a) => a.mode === "plan").map((a) => a.name)]);
  return {
    ...taskToolBase,
    description: agents.length > 0 ? `${BASE_DESCRIPTION}\nCustom agents:${listing}` : BASE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        description: { type: "string", description: "Three to six words, shown to the user" },
        prompt: { type: "string", description: "The full task" },
        agent: { type: "string", enum: names },
        fork: { type: "boolean" },
      },
      required: ["description", "prompt"],
    },
    describe(args) {
      const agent = args.agent ?? "explore";
      return { subject: agent, paths: [], title: `${agent} agent: ${args.description}`, schedule: readOnly.has(agent) ? "read" : "exec" };
    },
  };
}

const taskToolBase: Tool<Args> = {
  name: "task",
  kind: "meta",
  description: BASE_DESCRIPTION,
  parameters: {},
  describe(args) {
    const agent = args.agent ?? "explore";
    return { subject: agent, paths: [], title: `${agent} agent: ${args.description}`, schedule: agent === "explore" ? "read" : "exec" };
  },
  async execute(args, ctx) {
    const run = ctx.state.services?.runSubagent;
    if (!run) throw new ToolError("Subagents are not available here (a subagent cannot start another).");
    const result = await run(
      { agent: args.agent ?? "explore", description: args.description, prompt: args.prompt, fork: args.fork ?? false },
      ctx,
    );
    const fitted = ctx.state.spill.fit(result.text || "(the subagent returned no text)", 8_000, `task-${ctx.callId}`);
    const status = result.incomplete ? "\n\n[The subagent stopped before finishing; this is what it had.]" : "";
    return {
      content: `${fitted.text}${status}`,
      details: { childId: result.childId, agent: args.agent ?? "explore", steps: result.steps, usage: result.usage, incomplete: result.incomplete },
      isError: result.incomplete && !result.text,
    };
  },
};

export const taskTool: Tool<Args> = createTaskTool();
