import { type Tool, ToolError } from "./types.js";

interface Args {
  description: string;
  prompt: string;
  agent?: "explore" | "general";
  fork?: boolean;
}

export const taskTool: Tool<Args> = {
  name: "task",
  kind: "meta",
  description:
    'Hand a self-contained job to a subagent with its own context; only its final answer comes back. "explore" (default) can only read and search, and several run in parallel: use it for broad searches. "general" can edit and run commands, one at a time. fork: true starts it with this conversation so far, which is cheap and gives it the background. The prompt must say exactly what to do and what to return.',
  parameters: {
    type: "object",
    properties: {
      description: { type: "string", description: "Three to six words, shown to the user" },
      prompt: { type: "string", description: "The full task" },
      agent: { type: "string", enum: ["explore", "general"] },
      fork: { type: "boolean" },
    },
    required: ["description", "prompt"],
  },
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
