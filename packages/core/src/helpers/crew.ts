import { join, posix } from "node:path";
import type { LoggedEvent, LoggedEventData, SessionEvent } from "../events.js";
import { addUsage, type Usage, ZERO_USAGE } from "../provider.js";
import { editedPaths } from "../tools/edit.js";
import type { Session } from "../session.js";
import { atBase, catchUp, clearCopy, closeCopy, commitWork, type Copy, type CopyChange, copyChanges, type CopyFor, copyPatch, hasFolder, mergeWork, openCopy, reopenCopy, unresolved, writeWork } from "./copy.js";
import type { HelperEnd, HelperEndStatus, HelperEvidence, HelperRequest, HelperRound, HelperSettings, HelperStatus, HelperView } from "./types.js";

/** What the crew needs from the session it works for. */
export interface CrewHost {
  readonly cwd: string;
  sessionId(): string;
  settings(): HelperSettings;
  /** Where copies are kept; undefined when helpers share the folder. */
  copies(): string | undefined;
  /** Whether this helper may change files. */
  edits(request: HelperRequest): boolean;
  /** Whether it runs on an agent backend. */
  onAgent(request: HelperRequest): boolean;
  /** Start a helper's session, or with `childId` go on with it. */
  open(request: HelperRequest, at: { id: string; cwd: string; ownCopy: boolean; childId?: string; port?: number }): Session;
  /** The project's own checks, run on a helper's work before it comes back. */
  checks(): string[];
  /** Ask who decides whether these changes may come into the folder. `unproven`: why its checks say nothing. */
  mayBringIn(ask: { id: string; request: HelperRequest; end: HelperEnd; patch: string; unproven?: string }, signal: AbortSignal): Promise<{ allow: boolean; why?: string }>;
  /** Around writing a helper's work into the folder. Absolute paths. */
  writing(paths: string[]): void;
  written(paths: string[], evidence: readonly HelperEvidence[]): Promise<void>;
  /** What a helper that shares the folder does counts as the session's work. */
  shared(request: HelperRequest, event: SessionEvent): void;
  /** A helper's request for approval, or its end. */
  approval(child: Session, id: string, request: HelperRequest, event: SessionEvent): void;
  record(event: LoggedEventData): void;
  changed(view: HelperView): void;
  /** Something waits to be told to the model. */
  wake(): void;
}

interface Helper {
  view: HelperView;
  request: HelperRequest;
  /** The message its next round starts with. */
  next: string;
  copy?: Copy;
  child?: Session;
  control: AbortController;
  /** Used before this round, and told already. */
  told: Usage;
  steps: number;
  /** The user said that its work may come in, whatever the checks say. */
  accepted?: boolean;
  end?: HelperEnd;
  /** Its work may be written into the folder. */
  allowed?: boolean;
  lastSign: number;
  progress?: (text: string) => void;
  /** Told to whoever waits, or to the model. */
  ended: Promise<HelperRound>;
  finish: (round: HelperRound) => void;
  /** Ends the wait of whoever waits for it, not the helper. */
  free?: (waitingFor: string | undefined) => void;
  /** It does nothing any more. What it did may still have to come in. */
  rested: Promise<HelperEnd>;
  rest: (end: HelperEnd) => void;
}

const ACTIVE: readonly HelperStatus[] = ["waiting", "running", "checking"];
const GO_ON = "Fry was closed while you worked. Look at what is there, then go on from where you were.";
const CHECK_SECONDS = 300;
const TAIL = 1500;
/** The first port given to a helper; each gets its own ten. */
const FIRST_PORT = 4100;
/** Nothing checks these. Not .txt: requirements.txt and CMakeLists.txt are part of the program. */
const DOCS = /\.(md|mdx|rst|adoc)$/i;

/**
 * The helpers of one session (Phase 14): who works, who waits, what comes back. A helper that edits
 * works in its own copy; its work is checked there and written into the user's folder at a moment
 * the session chooses (`deliver`), so that a turn always knows what it started from.
 */
export class Crew {
  private readonly all = new Map<string, Helper>();
  private count = 0;
  private readonly ready: Helper[] = [];
  private closed = false;
  private watch: NodeJS.Timeout | undefined;
  /** Work comes into the folder one helper at a time. */
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: CrewHost) {}

  // ── what the user sees ─────────────────────────────────────────

  views(): HelperView[] {
    return [...this.all.values()].map((h) => ({ ...h.view }));
  }

  get active(): HelperView[] {
    return this.views().filter((v) => ACTIVE.includes(v.status));
  }

  /** Helpers that go on by themselves: nobody waits for them. */
  get background(): HelperView[] {
    return [...this.all.values()].filter((h) => ACTIVE.includes(h.view.status) && !h.request.wait).map((h) => ({ ...h.view }));
  }

  get waitsToTell(): readonly string[] {
    return this.ready.map((h) => h.view.id);
  }

  /** The session of a helper that works now, to follow it or talk to it. */
  session(id: string): Session | undefined {
    return this.all.get(id)?.child;
  }

  /** What the helpers at work have used that no total holds yet. */
  spending(): number {
    let sum = 0;
    for (const h of this.all.values()) if (h.child) sum += Math.max(h.child.stats().total.cost - h.told.cost, 0);
    return sum;
  }

  // ── work ───────────────────────────────────────────────────────

  /** `freed`: nobody has to wait for it any more, and why it has not begun when that is the reason. */
  start(request: HelperRequest, progress?: (text: string) => void): { id: string; ended: Promise<HelperRound>; freed: Promise<string | undefined> } {
    const id = `t${++this.count}`;
    const ownCopy = this.host.edits(request) && this.host.copies() !== undefined;
    const now = Date.now();
    const h: Helper = {
      view: { id, agent: request.agent, description: request.description, status: "waiting", startedAt: now, cost: 0, ...(ownCopy ? { ownCopy } : {}) },
      request,
      next: request.prompt,
      control: new AbortController(),
      told: ZERO_USAGE,
      steps: 0,
      lastSign: now,
      ...(progress ? { progress } : {}),
      ...later(),
    };
    const { promise: freed, resolve: free } = Promise.withResolvers<string | undefined>();
    h.free = free;
    this.all.set(id, h);
    this.recordStart(h);
    this.pump();
    return { id, ended: h.ended, freed };
  }

  /** Whoever waited for it does something else now: its end will be told like any other. */
  release(id: string): void {
    const h = this.all.get(id);
    if (!h?.request.wait) return;
    h.request = { ...h.request, wait: false };
    h.free?.(h.view.waitingFor);
  }

  /** A message for a helper. Says what happens with it, or throws when it cannot get it. */
  send(id: string, text: string): string {
    const h = this.find(id);
    if (h.view.status === "running" && h.child) {
      void h.child.prompt(text);
      return `${id} gets it at its next step.`;
    }
    if (h.view.status === "waiting") {
      h.next = `${h.next}\n\n${text}`;
      return `${id} has not begun yet; it gets this with its task.`;
    }
    if (h.view.status === "checking" || this.ready.includes(h)) throw new Error(`${id} is done, and its work is being checked and brought in. Send this again once you are told how that ended.`);
    this.goOn(h, h.view.childId ? text : `${h.next}\n\n${text}`);
    return `${id} goes on with this${h.view.waitingFor ? ` once it can: ${h.view.waitingFor}` : ""}. You are told when it ends.`;
  }

  /** Go on with a helper that Fry left behind when it was closed. */
  resume(id: string): string {
    const h = this.find(id);
    if (h.view.status !== "unfinished") throw new Error(`${id} is not waiting to go on.`);
    this.goOn(h, h.view.childId ? GO_ON : h.next);
    return `${id} goes on.`;
  }

  /** Resolves with its end once it does nothing any more; undefined when it had ended already. */
  async stop(id: string): Promise<HelperEnd | undefined> {
    const h = this.find(id);
    if (!ACTIVE.includes(h.view.status)) return undefined;
    h.control.abort();
    if (h.view.status === "waiting") this.over(h, { status: "stopped", report: "", why: "It was stopped before it began." });
    else h.child?.abort();
    return h.rested;
  }

  /** Stop those that go on by themselves. */
  stopAll(): string[] {
    const ids = this.background.map((v) => v.id);
    for (const id of ids) void this.stop(id);
    return ids;
  }

  /** The user wants a helper's work although its checks did not pass, or were never run. */
  async take(id: string): Promise<string> {
    const h = this.find(id);
    if (!h.end?.kept || !h.copy || ACTIVE.includes(h.view.status)) throw new Error(`${id} has no work that waits to come in.`);
    await reopenCopy(h.copy);
    h.accepted = h.allowed = true;
    h.end = { ...h.end, why: "The user brought its work in as it is." };
    Object.assign(h, later());
    this.ready.push(h);
    this.host.wake();
    return `${id}'s work comes in.`;
  }

  /** Forget a helper, and what it kept. */
  async drop(id: string): Promise<string> {
    const h = this.find(id);
    if (ACTIVE.includes(h.view.status)) throw new Error(`${id} still works. Stop it first.`);
    this.all.delete(id);
    this.host.record({ type: "helper.dropped", id });
    const store = this.host.copies();
    let had = h.copy !== undefined;
    if (h.copy) await closeCopy(h.copy, { deleteBranch: true });
    // Fry may have been closed between making its copy and noting it.
    else if (h.view.status === "unfinished" && store !== undefined) had = await clearCopy(this.copyFor(h, store));
    return `${id} is gone${had ? ", and so is its branch" : ""}.`;
  }

  /** Write finished work into the folder and record each end. Called between steps, or at the start of a turn. */
  async deliver(): Promise<string[]> {
    const ids: string[] = [];
    for (let h = this.ready.shift(); h; h = this.ready.shift()) {
      await this.bringIn(h);
      if (this.closed) return ids;
      this.tell(h);
      ids.push(h.view.id);
    }
    return ids;
  }

  /** The end of the next helper that ends. */
  async next(): Promise<void> {
    await Promise.race([...this.all.values()].filter((h) => ACTIVE.includes(h.view.status)).map((h) => h.ended));
  }

  /** The session goes on under another name: what is open moves with it. */
  move(switchTo: () => void): void {
    const open = [...this.all.values()].filter((h) => ACTIVE.includes(h.view.status) || h.view.status === "unfinished" || this.ready.includes(h) || h.end?.kept);
    for (const h of open) this.host.record({ type: "helper.moved", id: h.view.id });
    switchTo();
    for (const h of open) {
      this.recordStart(h);
      if (h.view.childId) this.recordWork(h);
    }
  }

  /** Read back what the log knows. Helpers that had not ended are marked, and wait for the user's word. */
  restore(events: readonly LoggedEvent[]): string[] {
    const left = new Set<string>();
    for (const e of events) {
      if (e.type === "helper.started") {
        const { type: _t, sessionId: _s, seq: _q, ts, id, ...request } = e;
        this.count = Math.max(this.count, Number(id.slice(1)) || 0);
        this.all.set(id, {
          view: { id, agent: e.agent, description: e.description, status: "unfinished", startedAt: ts, endedAt: ts, cost: 0 },
          request,
          next: e.prompt,
          control: new AbortController(),
          told: ZERO_USAGE,
          steps: 0,
          lastSign: ts,
          ...later(),
        });
        left.add(id);
      }
      if (e.type === "helper.moved" || e.type === "helper.dropped") {
        this.all.delete(e.id);
        left.delete(e.id);
      }
      const h = "id" in e && typeof e.id === "string" && e.type.startsWith("helper.") ? this.all.get(e.id) : undefined;
      if (!h) continue;
      h.view.endedAt = e.ts;
      if (e.type === "helper.working") {
        h.view = { ...h.view, childId: e.childId, model: e.model, status: "unfinished", ...(e.copy ? { ownCopy: true } : {}) };
        if (e.copy) h.copy = e.copy;
        left.add(h.view.id);
      }
      if (e.type === "helper.ended") {
        h.end = e.end;
        h.told = addUsage(h.told, e.usage);
        h.view = { ...h.view, status: e.end.status, end: e.end, cost: h.told.cost };
        if (!e.end.kept) delete h.copy;
        else if (h.copy) h.copy.base = e.end.kept.base;
        left.delete(h.view.id);
      }
    }
    return [...left];
  }

  close(): void {
    this.closed = true;
    if (this.watch) clearInterval(this.watch);
    this.watch = undefined;
    for (const h of this.all.values()) {
      h.control.abort();
      h.child?.close();
    }
  }

  // ── rounds ─────────────────────────────────────────────────────

  private find(id: string): Helper {
    const h = this.all.get(id.trim().toLowerCase());
    if (!h) throw new Error(`There is no helper ${id}. Helpers: ${[...this.all.keys()].join(", ") || "none"}.`);
    return h;
  }

  private goOn(h: Helper, text: string): void {
    h.next = text;
    h.request = { ...h.request, wait: false };
    delete h.end;
    delete h.accepted;
    delete h.allowed;
    delete h.view.end;
    delete h.view.endedAt;
    delete h.progress;
    h.control = new AbortController();
    Object.assign(h, later());
    h.view = { ...h.view, status: "waiting", startedAt: Date.now() };
    this.pump();
  }

  /** Start everyone who can start, in the order they came. */
  private pump(): void {
    if (this.closed) return;
    for (const h of this.all.values()) {
      if (h.view.status !== "waiting" || h.control.signal.aborted) continue;
      const why = this.blocked(h);
      if (why !== undefined) {
        if (h.view.waitingFor !== why) this.show(h, { waitingFor: why });
        // Finished work comes in at the model's next step. Were the model to wait here, that step never came.
        if (this.ready.some((o) => this.brings(o) && overlap(o.request.owns, h.request.owns))) this.release(h.view.id);
        continue;
      }
      delete h.view.waitingFor;
      this.show(h, { status: "running" });
      void this.round(h);
    }
    if (!this.watch && this.active.length > 0) {
      this.watch = setInterval(() => this.lookForSilence(), 15_000);
      this.watch.unref();
    }
  }

  /** It is done, and its work is still to come in. Without a copy the work is in the folder already. */
  private brings(h: Helper): boolean {
    return this.ready.includes(h) && h.copy !== undefined;
  }

  private blocked(h: Helper): string | undefined {
    const s = this.host.settings();
    const on = [...this.all.values()].filter((o) => o !== h && (this.ready.includes(o) ? this.brings(o) : o.view.status === "running" || o.view.status === "checking"));
    const clash = on.find((o) => overlap(o.request.owns, h.request.owns));
    if (clash) return `${clash.view.id} works on the same files`;
    // Without copies, only one may change the folder at a time.
    if (this.host.edits(h.request) && !h.view.ownCopy) {
      const other = on.find((o) => this.host.edits(o.request) && !o.view.ownCopy);
      if (other) return `${other.view.id} works in the same folder`;
    }
    const busy = on.filter((o) => !this.ready.includes(o));
    if (busy.length >= Math.max(1, s.atOnce ?? 4)) return `${busy.length} work already`;
    const agents = busy.filter((o) => this.host.onAgent(o.request)).length;
    if (agents >= Math.max(1, s.agentsAtOnce ?? 2) && this.host.onAgent(h.request)) return `${agents} work on your plan already`;
    return undefined;
  }

  private copyFor(h: Helper, dataDir: string): CopyFor {
    return { cwd: this.host.cwd, dataDir, run: this.host.sessionId().slice(-8), id: h.view.id };
  }

  private async round(h: Helper): Promise<void> {
    let end: HelperEnd;
    const { signal } = h.control;
    let unsubscribe: (() => void) | undefined;
    try {
      const store = this.host.copies();
      const place = h.view.ownCopy && store !== undefined;
      if (place) h.copy = h.copy ? await reopenCopy(h.copy) : await openCopy({ ...this.copyFor(h, store), signal });
      if (signal.aborted) throw new Error("It was stopped before it began.");
      const again = h.view.childId;
      const child = this.host.open(h.request, {
        id: h.view.id,
        cwd: h.copy?.cwd ?? this.host.cwd,
        ownCopy: Boolean(place),
        ...(again ? { childId: again } : {}),
        ...(place ? { port: FIRST_PORT + ((Number(h.view.id.slice(1)) || 1) % 100) * 10 } : {}),
      });
      h.child = child;
      h.view = { ...h.view, childId: child.id, model: `${child.model.provider}/${child.model.id}` };
      h.lastSign = Date.now();
      this.recordWork(h);
      unsubscribe = child.subscribe((e) => this.follow(h, child, e));
      this.show(h, {});
      await child.prompt(again ? h.next : this.brief(h));
      if (this.closed) return;
      end = await this.settle(h, child);
    } catch (error) {
      if (this.closed) return;
      end = { status: signal.aborted ? "stopped" : "failed", report: "", why: error instanceof Error ? error.message : String(error) };
    } finally {
      unsubscribe?.();
    }
    this.over(h, end);
  }

  /** The task as the helper gets it, with what it must know about where it works. */
  private brief(h: Helper): string {
    const { request, copy } = h;
    const extra: string[] = [];
    if (copy) {
      const checks = this.host.checks();
      extra.push(
        "You work in your own copy of the project, with the user's uncommitted changes in it. Change files here only. Do not commit, push, switch branches or install packages: Fry checks your work and brings it back.",
        `${copy.packages ? "Installed packages are shared with the user's folder" : "Installed packages are not here"}; neither are files that git ignores, such as .env and build output. For a server, use the port in $PORT.`,
      );
      if (request.owns?.length) extra.push(`Others work at the same time. Change only: ${request.owns.join(", ")}. If the task needs more, say so in your answer.`);
      if (checks.length > 0) extra.push(`At the end Fry runs: ${checks.map((c) => `\`${c}\``).join(", ")}. Your work comes back only when that passes.`);
    }
    if (request.done) extra.push(`It is done when: ${request.done}`);
    if (copy) extra.push("Answer in a few sentences: what you did, and what is open.");
    // Paths in the user's folder mean the same files in the copy.
    const prompt = copy ? h.next.split(this.host.cwd).join(copy.cwd) : h.next;
    return extra.length > 0 ? `${prompt}\n\n<fry-helper id="${h.view.id}">\n${extra.join("\n")}\n</fry-helper>` : prompt;
  }

  /** Follow what it does, for the user's list and for whoever waits. */
  private follow(h: Helper, child: Session, e: SessionEvent): void {
    h.lastSign = Date.now();
    if (h.view.stuck) this.show(h, { stuck: false });
    const doing = e.type === "tool.started" ? toolLine(e.call.name, e.call.args) : e.type === "agent.tool.progress" ? e.tool.title.slice(0, 120) : undefined;
    if (doing && doing !== h.view.doing) {
      h.progress?.(`${doing}\n`);
      this.show(h, { doing });
    }
    if (e.type === "assistant.message") this.show(h, { cost: child.stats().total.cost });
    if (e.type === "permission.requested") this.show(h, { asking: e.request.title });
    if (e.type === "permission.resolved") this.show(h, { asking: child.pendingApprovals[0]?.title });
    if (e.type === "permission.requested" || e.type === "permission.resolved") this.host.approval(child, h.view.id, h.request, e);
    if (!h.copy) this.host.shared(h.request, e);
  }

  /** Its turn is over: what did it do, does it hold, and may it come in? */
  private async settle(h: Helper, child: Session): Promise<HelperEnd> {
    const { signal } = h.control;
    const events = child.events();
    const replies = events.filter((e) => e.type === "assistant.message");
    const last = replies.at(-1);
    h.steps = replies.length;
    const report = last?.type === "assistant.message" ? last.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim() : "";
    const over = events.findLast((e) => e.type === "turn.ended");
    const reason = over?.type === "turn.ended" ? over.reason : "error";
    const [status, why] = howItEnded(reason, signal.aborted);
    const cut = last?.type === "assistant.message" && last.stopReason === "length";
    const end: HelperEnd = { status: status === "done" && cut ? "partly" : status, report, ...(why ? { why } : {}) };
    const open = child.todos.filter((t) => t.status !== "completed").map((t) => t.content);
    if (end.status !== "done" && open.length > 0) end.open = open.slice(0, 10);
    // From this round only: what an earlier one checked says nothing about the work since.
    const begun = events.findLastIndex((e) => e.type === "user.message" && !e.steer);
    const seen = events.slice(begun + 1).findLast((e) => e.type === "turn.proof");
    const proof = seen?.type === "turn.proof" ? seen.proof : undefined;

    if (!h.copy) {
      if (proof && proof.files.length > 0) {
        end.changes = proof.files;
        end.inFolder = true;
        end.evidence = proof.checks.filter((c) => !c.stale).map((c) => ({ command: c.command, ...(c.ok !== undefined ? { passed: c.ok } : {}) }));
      }
      return end;
    }

    const { copy } = h;
    this.show(h, { status: "checking", doing: undefined });
    await commitWork(copy, h.request.description);
    end.changes = await this.changes(copy);
    if (end.changes.length === 0 || end.status !== "done") return end;

    // The checks run on what the folder would become, not on what it was.
    const merged = await mergeWork(copy);
    if (!merged.unchanged) {
      await catchUp(copy, merged);
      end.changes = await this.changes(copy);
    }
    const clash = merged.conflicts.length > 0 ? merged.conflicts : await unresolved(copy);
    if (clash.length > 0) return { ...end, status: "partly", why: this.clash(copy, clash) };
    end.beyond = h.request.owns?.length ? end.changes.map((c) => c.path).filter((p) => !h.request.owns!.some((o) => within(p, o))) : [];
    if (end.beyond.length === 0) delete end.beyond;

    const trusted = merged.unchanged && proof ? proof.checks.filter((c) => c.ok && !c.stale).map((c) => c.command.trim()) : [];
    const commands = end.changes.every((c) => DOCS.test(c.path)) ? [] : this.host.checks();
    end.evidence = await this.check(h, child, copy, commands, trusted);
    if (signal.aborted) return { ...end, status: "stopped", why: "It was stopped while its work was checked." };
    const broken = end.evidence.filter((e) => e.passed === false && !e.before);
    if (broken.length > 0) return { ...end, status: "failed", why: "Fry ran the checks after it ended. Its work stays out of the project, because one fails with it that did not fail before." };

    const unproven = end.evidence.some((e) => !e.passed) ? (end.evidence.some((e) => e.before) ? "a check failed before its work, too, so it proves nothing" : "its checks could not run") : undefined;
    const may = await this.host.mayBringIn({ id: h.view.id, request: h.request, end, patch: await copyPatch(copy, 40_000), ...(unproven ? { unproven } : {}) }, signal);
    if (!may.allow) return { ...end, why: may.why ?? "Its work was not let into the project." };
    h.allowed = true;
    return end;
  }

  /** Its changes, with paths as seen from the folder Fry works in. */
  private async changes(copy: Copy): Promise<CopyChange[]> {
    return (await copyChanges(copy)).map((c) => ({ ...c, path: posix.relative(copy.folder, c.path) }));
  }

  private clash(copy: Copy, files: readonly string[]): string {
    return clashText(files.map((f) => posix.relative(copy.folder, f)));
  }

  private async check(h: Helper, child: Session, copy: Copy, commands: readonly string[], trusted: readonly string[]): Promise<HelperEvidence[]> {
    const out: HelperEvidence[] = [];
    const { signal } = h.control;
    for (const command of commands) {
      if (signal.aborted) break;
      if (trusted.includes(command)) {
        out.push({ command, passed: true });
        continue;
      }
      this.show(h, { doing: `check: ${command}` });
      const r = await child.check(command, signal, CHECK_SECONDS);
      if (!r || r.exitCode === null) out.push({ command });
      else if (r.exitCode === 0) out.push({ command, passed: true });
      else {
        const text = r.output.trim();
        const tail = text.length > TAIL ? `…${text.slice(-TAIL)}` : text;
        // A check that failed all along says nothing about this work.
        const before = await atBase(copy, () => child.check(command, signal, CHECK_SECONDS));
        out.push({ command, passed: false, ...(before && before.exitCode !== 0 && before.exitCode !== null ? { before: true } : {}), tail });
      }
    }
    return out;
  }

  /** A round is over. Whoever waits gets it now; else it waits for the session's next good moment. */
  private over(h: Helper, end: HelperEnd): void {
    h.end = end;
    h.rest(end);
    if (!h.request.wait) {
      this.ready.push(h);
      this.host.wake();
      // Its place is free, although its work is not in yet.
      this.pump();
      return;
    }
    void this.bringIn(h).then(() => {
      if (this.closed) return;
      // Its end was asked for while it came in, or nobody waits any more: either way it is told once.
      if (h.request.wait) return this.tell(h);
      this.ready.push(h);
      this.host.wake();
      this.pump();
    });
  }

  private bringIn(h: Helper): Promise<void> {
    const run = this.writing.then(() => this.write(h)).catch((error: unknown) => {
      const { inFolder: _in, ...end } = h.end!;
      h.end = { ...end, why: `Its work could not be brought in: ${error instanceof Error ? error.message : String(error)}`, ...(h.copy ? { kept: { branch: h.copy.branch, base: h.copy.base } } : {}) };
    });
    this.writing = run;
    return run;
  }

  /** Write its work into the folder when it may come in, and put its copy away. */
  private async write(h: Helper): Promise<void> {
    const { copy } = h;
    const end = h.end!;
    if (!copy || end.inFolder) return;
    if (!end.changes?.length) {
      await closeCopy(copy, { deleteBranch: true });
      delete h.copy;
      return;
    }
    for (let tries = 0; h.allowed; tries++) {
      const merged = await mergeWork(copy);
      if (merged.conflicts.length > 0) {
        await catchUp(copy, merged);
        h.end = { ...end, status: "partly", why: this.clash(copy, merged.conflicts), changes: await this.changes(copy) };
        break;
      } else {
        const paths = [...merged.write, ...merged.remove].map((p) => join(copy.repo, p));
        this.host.writing(paths);
        if (!(await writeWork(copy, merged))) {
          if (tries >= 20) throw new Error("its files kept changing in the project");
          await new Promise((r) => setTimeout(r, 25 * (tries + 1)));
          continue;
        }
        await this.host.written(paths, merged.unchanged && !h.accepted ? (end.evidence ?? []) : []);
        h.end = { ...end, inFolder: true, ...(merged.unchanged || !end.evidence?.length ? {} : { newer: true }) };
        delete h.end.kept;
        await closeCopy(copy, { deleteBranch: true });
        delete h.copy;
        return;
      }
    }
    if (hasFolder(copy)) await closeCopy(copy, { deleteBranch: false });
    h.end = { ...h.end!, kept: { branch: copy.branch, base: copy.base } };
  }

  /** Put its end in the log, for the model and the totals. */
  private tell(h: Helper): void {
    const end = h.end!;
    const total = h.child ? h.child.stats().total : h.told;
    const usage = minus(total, h.told);
    h.told = total;
    h.child?.close();
    delete h.child;
    const childId = h.view.childId ?? "";
    this.host.record({ type: "helper.ended", id: h.view.id, agent: h.view.agent, description: h.view.description, end, usage, ...(h.request.wait ? { waited: true } : {}) });
    const { doing: _d, asking: _a, waitingFor: _w, stuck: _s, ...view } = h.view;
    h.view = { ...view, status: end.status, end, endedAt: h.view.endedAt ?? Date.now(), cost: total.cost };
    this.host.changed({ ...h.view });
    h.finish({ end, childId, steps: h.steps, usage });
    this.pump();
    if (this.active.length === 0 && this.watch) {
      clearInterval(this.watch);
      this.watch = undefined;
    }
  }

  private lookForSilence(now = Date.now()): void {
    const minutes = this.host.settings().stuckAfter ?? 5;
    for (const h of this.all.values()) {
      if (h.view.status !== "running" || h.view.stuck || h.view.asking || now - h.lastSign < minutes * 60_000) continue;
      this.show(h, { stuck: true });
      this.host.record({ type: "helper.note", id: h.view.id, text: `Helper ${h.view.id} (${h.view.description}) has given no sign of life for ${minutes} minutes. Last seen: ${h.view.doing ?? "thinking"}. Leave it, send it a message, or stop it.` });
      this.host.wake();
    }
  }

  private show(h: Helper, change: Partial<{ [K in keyof HelperView]: HelperView[K] | undefined }>): void {
    const view = { ...h.view, ...change } as Record<string, unknown>;
    for (const key of Object.keys(view)) if (view[key] === undefined) delete view[key];
    h.view = view as unknown as HelperView;
    if (!this.closed) this.host.changed({ ...h.view });
  }

  private recordStart(h: Helper): void {
    const { own: _own, ...request } = h.request;
    this.host.record({ type: "helper.started", id: h.view.id, ...request });
  }

  private recordWork(h: Helper): void {
    this.host.record({ type: "helper.working", id: h.view.id, childId: h.view.childId!, model: h.view.model ?? "", ...(h.copy ? { copy: { ...h.copy } } : {}) });
  }
}

function later(): Pick<Helper, "ended" | "finish" | "rested" | "rest"> {
  const { promise: ended, resolve: finish } = Promise.withResolvers<HelperRound>();
  const { promise: rested, resolve: rest } = Promise.withResolvers<HelperEnd>();
  return { ended, finish, rested, rest };
}

function howItEnded(reason: string, stopped: boolean): [HelperEndStatus, string?] {
  if (stopped || reason === "interrupted") return ["stopped", "It was stopped before it was done."];
  switch (reason) {
    case "done":
      return ["done"];
    case "step-limit":
      return ["partly", "It used all its steps."];
    case "budget":
      return ["partly", "It used up its share of the money."];
    case "repeated":
      return ["partly", "It repeated the same call, so Fry stopped it."];
    case "hook":
      return ["partly", "A hook stopped it."];
    default:
      return ["failed", "Its model failed."];
  }
}

function clashText(files: readonly string[]): string {
  return `The project changed in the same places meanwhile: ${files.slice(0, 8).join(", ")}. Its copy now has both versions there, between markers. Have it settle them with task_send, or make the change yourself.`;
}

function toolLine(name: string, args: Record<string, unknown>): string {
  const files = editedPaths(args);
  const what = files.length > 0 ? files.join(", ") : typeof args.command === "string" ? args.command : typeof args.pattern === "string" ? args.pattern : "";
  return `${name} ${what}`.trim().split("\n")[0]!.slice(0, 120);
}

const plain = (path: string) =>
  path
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .split(/[*?[{]/, 1)[0]!
    .replace(/\/+$/, "");

/** Whether a file is one of those a helper was given: the file itself, or inside the folder. */
export function within(path: string, owned: string): boolean {
  const p = plain(path);
  const o = plain(owned);
  return o === "" || o === "." || p === o || p.startsWith(/[*?[{]/.test(owned) ? o : `${o}/`);
}

/** Whether two helpers were given a file in common. */
export function overlap(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return Boolean(a?.some((x) => b?.some((y) => within(x, y) || within(y, x))));
}

function minus(a: Usage, b: Usage): Usage {
  return { input: a.input - b.input, output: a.output - b.output, cacheRead: a.cacheRead - b.cacheRead, cacheWrite: a.cacheWrite - b.cacheWrite, cost: Math.max(a.cost - b.cost, 0) };
}
