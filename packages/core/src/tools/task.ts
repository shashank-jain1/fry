import type { AgentDefinition } from "../extensions/types.js";
import { renderHelperEnd } from "../helpers/text.js";
import { type AnyTool, type Tool, ToolError } from "./types.js";

interface Args {
  description: string;
  prompt: string;
  agent?: string;
  fork?: boolean;
  owns?: string[];
  done?: string;
  wait?: boolean;
}

const DESCRIPTION =
  'Hand a self-contained job to a subagent with its own context; only its final answer comes back. "explore" (default) can only read and search, and several run in parallel: use it for broad searches. "general" can edit and run commands, one at a time. fork: true starts it with this conversation so far, which is cheap and gives it the background. The prompt must say exactly what to do and what to return.';

const BACKGROUND_DESCRIPTION =
  'Hand a self-contained job to a helper with its own context. "explore" (default) only reads and searches: use it for broad searches. "general" works in its own copy of the project; its changes come into the project once the checks pass there. A helper costs as much as doing it yourself: use one for a wide search, for changes that share no file, or for a review that must not know your reasoning, never for small or dependent steps. Helpers that edit go on by themselves: you get an id, do other work or end your turn, and are told when they end. The prompt must stand alone: the goal, what is known, what to return. fork: true gives the helper this conversation.';

/** The model speaks of something only this conversation has. */
const POINTS_BACK = /\b(as (?:we )?(?:discussed|mentioned|described|explained|shown) (?:above|earlier|before)?|(?:mentioned|described|shown|listed) above|the above|see above|(?:earlier|before) in (?:this|our) conversation|we (?:discussed|talked about|agreed))\b/i;
const MIN_BRIEF = 60;

/**
 * The task tool, offering explore, general and any custom agents. With `background`, helpers that
 * edit work in copies of their own and the model goes on meanwhile (Phase 14).
 */
export function createTaskTool(agents: readonly AgentDefinition[] = [], opts: { background?: boolean } = {}): Tool<Args> {
  const names = ["explore", "general", ...agents.map((a) => a.name)];
  const listing = agents.map((a) => `\n- ${a.name}: ${a.description.replace(/\s+/g, " ").trim().slice(0, 200)}`).join("");
  const background = opts.background === true;
  const base = background ? BACKGROUND_DESCRIPTION : DESCRIPTION;
  return {
    name: "task",
    kind: "meta",
    // Claude Code has helpers of its own, but none that Fry checks, or that run on another model.
    ...(background ? { offer: "agents" as const } : {}),
    description: agents.length > 0 ? `${base}\nCustom agents:${listing}` : base,
    parameters: {
      type: "object",
      properties: {
        description: { type: "string", description: "Three to six words, shown to the user" },
        prompt: { type: "string", description: "The full task" },
        agent: { type: "string", enum: names },
        fork: { type: "boolean" },
        ...(background
          ? {
              owns: { type: "array", items: { type: "string" }, description: "Files or folders it may change. Needed when it edits" },
              done: { type: "string", description: "How to know it is done: a command, or what must be true. Needed when it edits" },
              wait: { type: "boolean", description: "true: nothing else happens until it ends, not even other helpers. Leave it out for helpers that edit; for ones that read it is true" },
            }
          : {}),
      },
      required: ["description", "prompt"],
    },
    describe(args, state) {
      const agent = args.agent ?? "explore";
      const helpers = state.services?.helpers;
      // Beside each other: helpers that only read, that have a copy, or that nobody waits for.
      const apart = !(helpers?.edits(agent) ?? agent !== "explore") || helpers?.ownCopy(agent);
      return { subject: agent, paths: [], title: `${agent} agent: ${args.description}`, schedule: apart ? "read" : "exec" };
    },
    async execute(args, ctx) {
      const helpers = ctx.state.services?.helpers;
      if (!helpers) throw new ToolError("Subagents are not available here (a subagent cannot start another).");
      const agent = args.agent ?? "explore";
      const edits = helpers.edits(agent);
      if (background) checkBrief(args, edits);
      // Without a copy of its own it would change files under the model's hands.
      const wait = !background || (edits && !helpers.ownCopy(agent)) || (args.wait ?? !edits);
      const { id, waitingFor, round } = await helpers.run(
        { agent, description: args.description, prompt: args.prompt, fork: args.fork ?? false, wait, ...(args.owns?.length ? { owns: args.owns } : {}), ...(args.done ? { done: args.done } : {}) },
        ctx,
      );
      if (!round) {
        const begun = waitingFor ? `Helper ${id} will begin once it can: ${waitingFor}.` : `Helper ${id} works on it.`;
        return { content: `${begun} You will be told when it ends; do not wait for it or do its work yourself.`, details: { helper: id, agent, background: true } };
      }
      const { end } = round;
      const text = background || end.changes?.length || end.status !== "done" ? renderHelperEnd(id, agent, end) : end.report || "(the subagent returned no text)";
      const fitted = ctx.state.spill.fit(text, 8_000, `task-${ctx.callId}`);
      return {
        content: fitted.text,
        details: { helper: id, childId: round.childId, agent, steps: round.steps, usage: round.usage, status: end.status, incomplete: end.status !== "done" },
        isError: end.status !== "done" && !end.report,
      };
    },
  };
}

/** What a helper needs to know and the prompt does not say, in one line. It sees nothing of the conversation. */
function checkBrief(args: Args, edits: boolean): void {
  const missing: string[] = [];
  if (!args.fork) {
    const back = POINTS_BACK.exec(args.prompt)?.[0];
    if (back) missing.push(`the helper does not see this conversation, so "${back.trim()}" means nothing to it: write it out, or use fork: true`);
    else if (args.prompt.trim().length < MIN_BRIEF) missing.push("the prompt is too short to stand alone: give the goal, what you know already (files, causes), and what to return");
  }
  if (edits && !args.owns?.length) missing.push("owns: the files or folders it may change");
  if (edits && !args.done?.trim()) missing.push("done: how it knows that it is finished");
  if (missing.length > 0) throw new ToolError(`Not started. Missing: ${missing.join("; ")}.`, undefined, "fix-arguments");
}

export const taskTool: Tool<Args> = createTaskTool();

const service = (ctx: { state: { services?: { helpers?: import("./types.js").HelperService } } }) => {
  const helpers = ctx.state.services?.helpers;
  if (!helpers) throw new ToolError("A helper cannot talk to other helpers.");
  return helpers;
};

const taskSendTool: Tool<{ id: string; text: string }> = {
  name: "task_send",
  kind: "meta",
  offer: "agents",
  description: "Send a helper a message. One that has ended goes on with it, knowing all it did.",
  parameters: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["id", "text"] },
  describe: (args) => ({ subject: args.id, paths: [], title: `Tell ${args.id}: ${args.text.split("\n")[0]!.slice(0, 80)}` }),
  async execute(args, ctx) {
    try {
      return { content: service(ctx).send(args.id, args.text), details: { helper: args.id } };
    } catch (error) {
      throw error instanceof ToolError ? error : new ToolError(error instanceof Error ? error.message : String(error));
    }
  },
};

const taskStopTool: Tool<{ id: string }> = {
  name: "task_stop",
  kind: "meta",
  offer: "agents",
  description: "Stop a helper. What it did is kept on its branch.",
  parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  describe: (args) => ({ subject: args.id, paths: [], title: `Stop ${args.id}` }),
  async execute(args, ctx) {
    try {
      return { content: await service(ctx).stop(args.id), details: { helper: args.id } };
    } catch (error) {
      throw error instanceof ToolError ? error : new ToolError(error instanceof Error ? error.message : String(error));
    }
  },
};

/** The same tools with helpers that work in the background, or without. */
export function withHelperTools(tools: readonly AnyTool[], agents: readonly AgentDefinition[], background: boolean): AnyTool[] {
  if (!tools.some((t) => t.name === "task")) return [...tools];
  const rest = tools.filter((t) => t.name !== "task" && t.name !== "task_send" && t.name !== "task_stop");
  return [...rest, createTaskTool(agents, { background }), ...(background ? [taskSendTool, taskStopTool] : [])];
}
