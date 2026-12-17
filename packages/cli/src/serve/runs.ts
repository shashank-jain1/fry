import type { ApprovalResponse, PermissionRequest, WorkflowEvent, WorkflowRun } from "@fry/core";
import type { LiveSession } from "./live.js";

interface Tracked {
  run: WorkflowRun;
  name: string;
  live: LiveSession;
  off: () => void;
}

/**
 * Workflow runs started from GUI sessions (/workflow, /delegate, /goal, the Workflows view).
 * Their approvals show with the session's own; their result is recorded in the session when they
 * finish, as the TUI does, so the model sees it with the next message.
 */
export class RunRegistry {
  private readonly runs = new Map<string, Tracked>();

  track(live: LiveSession, run: WorkflowRun, name: string): void {
    const off = run.subscribe((event) => this.onEvent(run.id, event));
    this.runs.set(run.id, { run, name, live, off });
    live.notify("info", `Workflow ${name} started (run ${run.id}).`);
    live.scheduleState();
  }

  private onEvent(runId: string, event: WorkflowEvent): void {
    const t = this.runs.get(runId);
    if (!t) return;
    if (event.type === "permission.requested" || event.type === "permission.resolved" || event.type === "run.finished") t.live.scheduleState();
    t.live.broadcastRun(event);
    if (event.type === "run.finished") {
      t.off();
      this.runs.delete(runId);
      const r = event.result;
      const output = typeof r.output === "string" ? r.output : r.output === undefined ? "" : JSON.stringify(r.output, null, 2);
      t.live.session.recordWorkflowResult({ runId: r.runId, name: t.name, status: r.status, output, ...(r.error ? { error: r.error } : {}), cost: r.cost });
    }
  }

  /** The run this session started that has not finished, if any. */
  activeFor(live: LiveSession): { id: string; name: string } | undefined {
    for (const [id, t] of this.runs) if (t.live === live) return { id, name: t.name };
    return undefined;
  }

  /** Approvals waiting in runs this session started. */
  approvalsFor(live: LiveSession): (PermissionRequest & { runId: string; runName: string })[] {
    const out: (PermissionRequest & { runId: string; runName: string })[] = [];
    for (const [id, t] of this.runs) if (t.live === live) for (const r of t.run.pendingApprovals()) out.push({ ...r, runId: id, runName: t.name });
    return out;
  }

  /** Answer a run's approval. Returns false when no run of this session asked it. */
  respond(live: LiveSession, callId: string, response: ApprovalResponse): boolean {
    for (const t of this.runs.values()) {
      if (t.live !== live) continue;
      if (t.run.pendingApprovals().some((r) => r.callId === callId)) {
        t.run.respond(callId, response);
        return true;
      }
    }
    return false;
  }

  /** Stop a run; it can be resumed later. */
  stop(runId: string): boolean {
    const t = this.runs.get(runId);
    if (!t) return false;
    t.run.abort();
    return true;
  }

  isLive(runId: string): boolean {
    return this.runs.has(runId);
  }

  stopAllFor(live: LiveSession): void {
    for (const t of this.runs.values()) if (t.live === live) t.run.abort();
  }
}
