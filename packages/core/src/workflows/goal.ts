import { digestOf } from "./schema.js";
import { type ScriptWorkflow, StepFailure, type WorkflowApi } from "./engine.js";

/**
 * The built-in `goal` workflow behind `/goal <condition>` (docs/phases/phase-4-models-and-agents.md §9).
 * Each round is an agent turn with the goal restated, then a check: a command that exits 0
 * when the goal is met, or the `reviewer` role judging the condition against the latest diff
 * and reply. It stops when the goal is met, after `max` rounds, on abort or when the budget
 * runs out. Round steps are `round-<n>`, `check-<n>` and `judge-<n>`, so a stopped run resumes.
 */

export const GOAL_MAX_ROUNDS = 20;

const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["pass", "fail"] },
    reasons: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "reasons"],
};

export interface GoalResult {
  met: true;
  rounds: number;
  by: "check" | "reviewer";
  /** The check's output tail, or the reviewer's reasons. */
  detail: string;
}

function tail(text: string, max = 3000): string {
  const t = text.trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

async function run(wf: WorkflowApi): Promise<GoalResult> {
  const goal = String(wf.inputs.goal ?? "").trim();
  if (!goal) throw new Error("Say what the goal is: /goal <condition>.");
  const check = String(wf.inputs.check ?? "").trim();
  const agent = String(wf.inputs.agent ?? "general");
  const reviewer = String(wf.inputs.reviewer ?? "role:reviewer");
  const max = Math.max(1, Math.min(Number(wf.inputs.max ?? 5) || 5, GOAL_MAX_ROUNDS));
  let feedback = "";
  for (let round = 1; round <= max; round++) {
    const reply = await wf.agent(`round-${round}`, {
      agent,
      prompt: [
        `Keep working until this goal is met: ${goal}`,
        `This is round ${round} of at most ${max}.${check ? ` After this round Fry runs \`${check}\`; the goal is met when it exits 0.` : " After this round a reviewer judges whether the goal is met."}`,
        feedback ? `\nAfter the last round:\n${feedback}` : "",
        "\nWork toward the goal now. When you stop, say briefly what you did and what is left.",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    if (check) {
      const r = await wf.tool(`check-${round}`, "bash", { command: check, timeout: 600 });
      if (r.ok) return { met: true, rounds: round, by: "check", detail: tail(r.output) };
      feedback = `The check \`${check}\` failed:\n${tail(r.output)}`;
      continue;
    }
    let verdict: { verdict: string; reasons: string[] };
    try {
      verdict = (await wf.agent(`judge-${round}`, {
        agent: "explore",
        model: reviewer,
        output: VERDICT_SCHEMA,
        prompt: [
          `Judge whether this goal is met: ${goal}`,
          "Look at the current state of the work: run git diff and git status, and read the files involved.",
          `The agent's latest reply was:\n${typeof reply === "string" ? tail(reply, 4000) : JSON.stringify(reply)}`,
          'Its claim that it is done counts for nothing on its own. Answer "pass" only if the goal is met now.',
        ].join("\n\n"),
      })) as { verdict: string; reasons: string[] };
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      verdict = { verdict: "fail", reasons: [`the reviewer gave no verdict: ${error.reason}`] };
    }
    if (verdict.verdict === "pass") return { met: true, rounds: round, by: "reviewer", detail: verdict.reasons.join("\n") };
    feedback = `A reviewer judged the goal not met yet:\n${verdict.reasons.map((r) => `- ${r}`).join("\n")}`;
  }
  throw new Error(`The goal was not met after ${max} round${max === 1 ? "" : "s"}. ${feedback.split("\n")[0] ?? ""}`.trim());
}

export const goalWorkflow: ScriptWorkflow = {
  kind: "script",
  name: "goal",
  description: "Keep working until a goal is met, checked by a command or a reviewer (/goal).",
  inputs: {
    goal: { type: "string", required: true, description: "The condition to reach" },
    check: { type: "string", default: "", description: "A command that exits 0 when the goal is met; empty means a reviewer judges" },
    max: { type: "number", default: 5, description: `Rounds at most (up to ${GOAL_MAX_ROUNDS})` },
    agent: { type: "string", default: "general", description: "The agent that does the work" },
    reviewer: { type: "string", default: "role:reviewer", description: "The model that judges, when there is no check" },
  },
  source: "builtin:goal",
  digest: digestOf("builtin:goal v1"),
  run,
};
