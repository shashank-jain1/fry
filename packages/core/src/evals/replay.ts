import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Trajectory, TrajectoryStep } from "../export.js";
import { EventLog } from "../log.js";
import type { PermissionMode } from "../permissions.js";
import type { ModelInfo, ModelProvider, Part, StreamEvent, StreamRequest } from "../provider.js";
import type { SandboxConfig } from "../sandbox/policy.js";
import { Session } from "../session.js";
import type { AnyTool } from "../tools/types.js";

/**
 * Replay (Phase 6 §3.4): a recorded session's model replies are played back in order while
 * today's tools really run, in a copy of the starting files. Each new tool result is compared
 * with the recorded one, so a session becomes a regression test for tool behaviour.
 */

export interface ReplayDifference {
  step: number;
  callId: string;
  name: string;
  recorded: string;
  replayed: string;
  /** The first line that differs, for a short report. */
  firstDiff: string;
}

export interface ReplayReport {
  steps: number;
  /** Steps the session asked for and got. */
  played: number;
  compared: number;
  same: number;
  differences: ReplayDifference[];
  /** Set when the session wanted a step that was not recorded, or stopped early. */
  diverged?: string;
}

export interface ReplayOptions {
  /** The folder to run in: a copy of the session's starting files. */
  dir: string;
  /** Default auto-edit with the sandbox required, so recorded commands cannot reach outside `dir`. */
  mode?: PermissionMode;
  sandbox?: SandboxConfig;
  tools?: AnyTool[];
  /** Override for tests. */
  snapshot?: (cwd: string) => Record<string, string>;
}

const REPLAY_MODEL: ModelInfo = { provider: "replay", id: "recorded", name: "Recorded replies", contextWindow: 1_000_000, maxOutput: 100_000, reasoning: false };

class ReplayProvider implements ModelProvider {
  played = 0;
  exhausted = false;
  constructor(private readonly steps: TrajectoryStep[], private readonly rewrite: (parts: Part[]) => Part[]) {}
  listModels(): ModelInfo[] {
    return [REPLAY_MODEL];
  }
  resolveModel(): ModelInfo | undefined {
    return REPLAY_MODEL;
  }
  async isConfigured(): Promise<boolean> {
    return true;
  }
  async *stream(_request: StreamRequest): AsyncIterable<StreamEvent> {
    const step = this.steps[this.played];
    if (!step) {
      this.exhausted = true;
      yield { type: "done", result: { parts: [{ type: "text", text: "" }], usage: zero(), stopReason: "stop" } };
      return;
    }
    this.played++;
    const parts = this.rewrite(step.parts);
    for (const p of parts) {
      if (p.type === "text" && p.text) yield { type: "text", delta: p.text };
      else if (p.type === "toolCall") {
        yield { type: "toolcall.start", id: p.id, name: p.name };
        yield { type: "toolcall", call: p };
      }
    }
    const stopReason = parts.some((p) => p.type === "toolCall") ? "toolUse" : "stop";
    yield { type: "done", result: { parts, usage: zero(), stopReason } };
  }
}

function zero() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

/** Remove what legitimately changes between runs: durations, timestamps, temp names. */
export function normaliseResult(text: string, dir: string, originalCwd: string): string {
  let out = text;
  if (dir && originalCwd && dir !== originalCwd) out = out.split(dir).join(originalCwd);
  return out
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z\b/g, "<time>")
    .replace(/\b\d+(\.\d+)?\s?(ms|s)\b/g, "<duration>")
    .replace(/fry-cwd-[0-9a-f-]{36}/g, "fry-cwd-<id>")
    .replace(/\/[^\s"']*\/spill\/[^\s"']+/g, "<spill>")
    .replace(/\bjob_[a-z0-9]+\b/g, "job_<id>")
    .replace(/[ \t]+$/gm, "");
}

function firstDiff(a: string, b: string): string {
  const x = a.split("\n");
  const y = b.split("\n");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) return `line ${i + 1}: recorded ${JSON.stringify((x[i] ?? "<none>").slice(0, 120))}, now ${JSON.stringify((y[i] ?? "<none>").slice(0, 120))}`;
  }
  return "same";
}

export async function replayTrajectory(trajectory: Trajectory, opts: ReplayOptions): Promise<ReplayReport> {
  const original = trajectory.session.cwd;
  const rewrite = (parts: Part[]): Part[] => {
    if (!original || original === "/" || original === opts.dir) return structuredClone(parts);
    return JSON.parse(JSON.stringify(parts).split(JSON.stringify(original).slice(1, -1)).join(JSON.stringify(opts.dir).slice(1, -1))) as Part[];
  };
  const provider = new ReplayProvider(trajectory.steps, rewrite);
  const spill = join(opts.dir, ".fry-replay-spill");
  mkdirSync(spill, { recursive: true });
  const session = Session.create({
    log: new EventLog(":memory:"),
    provider,
    model: REPLAY_MODEL,
    cwd: opts.dir,
    version: "replay",
    instructions: false,
    jobPollMs: 0,
    spillRoot: spill,
    maxSteps: trajectory.steps.length + 2,
    mode: opts.mode ?? "auto-edit",
    sandbox: opts.sandbox ?? { enabled: true },
    ...(opts.tools ? { tools: opts.tools } : {}),
    ...(opts.snapshot ? { snapshot: opts.snapshot } : {}),
  });
  // Nobody answers approvals in a replay: an ask is refused, and shows up as a difference.
  session.subscribe((e) => {
    if (e.type === "permission.requested") session.respond(e.request.callId, { decision: "deny", feedback: "replay: nobody can approve" });
  });
  let diverged: string | undefined;
  try {
    const prompts = trajectory.steps.filter((s) => s.user !== undefined);
    for (const step of prompts) {
      if (provider.played !== step.index - 1) {
        diverged = `diverged before step ${step.index}: the replay had played ${provider.played} steps`;
        break;
      }
      await session.prompt(step.user!);
      if (provider.exhausted) {
        diverged = `diverged at step ${provider.played + 1}: the session asked for a step that was not recorded`;
        break;
      }
    }
    if (!diverged && provider.played < trajectory.steps.length) diverged = `stopped after ${provider.played} of ${trajectory.steps.length} steps`;
  } finally {
    session.close();
  }
  const now = new Map<string, string>();
  for (const e of session.events()) if (e.type === "tool.result") now.set(e.callId, e.content);
  const differences: ReplayDifference[] = [];
  let compared = 0;
  for (const step of trajectory.steps.slice(0, provider.played)) {
    for (const r of step.toolResults) {
      const replayed = now.get(r.callId);
      if (replayed === undefined) continue;
      compared++;
      const a = normaliseResult(r.content, opts.dir, original);
      const b = normaliseResult(replayed, opts.dir, original);
      if (a !== b) differences.push({ step: step.index, callId: r.callId, name: r.name, recorded: r.content, replayed, firstDiff: firstDiff(a, b) });
    }
  }
  return { steps: trajectory.steps.length, played: provider.played, compared, same: compared - differences.length, differences, ...(diverged ? { diverged } : {}) };
}
