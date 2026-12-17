import type { LoggedEvent } from "@fry/core";
import { api, type CommandResult, type Info } from "./api.js";
import type { ChatView } from "./chat.js";
import { ago, append, clear, h, icon, markdown, shortPath } from "./dom.js";
import { formatCost, formatDuration } from "./model.js";
import { sheet, toast } from "./sheets.js";

/** The task board, workflows, the run viewer, memory and the gateway (Phase 7 §6–§8). */

export interface ViewContext {
  info: Info;
  session(): string | undefined;
  openSession(id: string): void;
  openRun(id: string): void;
  chat(): ChatView | undefined;
}

function needSession(ctx: ViewContext, what: string): HTMLElement | undefined {
  if (ctx.session()) return undefined;
  return h("section", { class: "view" }, h("h1", { text: what }), h("p", { class: "muted", text: "Open a session first: this view shows its folder." }));
}

// ── task board (§7) ────────────────────────────────────────────

interface TaskRow {
  id: string;
  title: string;
  agent: string;
  status: string;
  branch?: string;
  tool?: string;
  startedAt?: number;
  endedAt?: number;
  cost: number;
  reasons: string[];
}

const COLUMNS: { key: string; label: string; statuses: string[] }[] = [
  { key: "planned", label: "Planned", statuses: ["planning", "planned", "queued"] },
  { key: "working", label: "Working", statuses: ["working"] },
  { key: "checking", label: "Checking", statuses: ["verifying", "checking", "reviewing"] },
  { key: "passed", label: "Passed", statuses: ["passed"] },
  { key: "merged", label: "Merged", statuses: ["merged"] },
  { key: "failed", label: "Failed", statuses: ["failed"] },
];

export function boardView(ctx: ViewContext): HTMLElement {
  const missing = needSession(ctx, "Task board");
  if (missing) return missing;
  const id = ctx.session()!;
  const columns = h("div", { class: "board" });
  const summary = h("div", { class: "muted" });
  const root = h("section", { class: "view wide" }, h("div", { class: "view-head" }, h("h1", { text: "Task board" }), summary), columns);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const load = async () => {
    if (!root.isConnected && timer) return;
    try {
      const r = await api.get<{ runs: { runId: string; goal: string; status: string; live: boolean; updatedAt: number; tasks: TaskRow[] }[] }>(`sessions/${id}/board`);
      draw(r.runs);
    } catch (error) {
      summary.textContent = (error as Error).message;
    }
    timer = setTimeout(() => {
      if (root.isConnected) void load();
    }, 5000);
  };
  const draw = (runs: { runId: string; goal: string; status: string; live: boolean; tasks: TaskRow[] }[]) => {
    clear(columns);
    const tasks = runs.flatMap((r) => r.tasks.filter((t) => t.id !== "plan").map((t) => ({ ...t, run: r })));
    summary.textContent = runs.length === 0 ? "No /delegate runs in this folder in the last week. Try /delegate <goal> --check \"pnpm test\"." : `${tasks.length} task${tasks.length === 1 ? "" : "s"} from ${runs.length} run${runs.length === 1 ? "" : "s"} in the last week`;
    for (const col of COLUMNS) {
      const mine = tasks.filter((t) => col.statuses.includes(t.status));
      const list = h("div", { class: "col-cards" });
      for (const t of mine) {
        const elapsed = t.startedAt ? formatDuration((t.endedAt ?? Date.now()) - t.startedAt) : "";
        const card = h(
          "article",
          { class: `task ${t.status}${t.run.status === "stopped" ? " stopped" : ""}`, tabindex: 0 },
          h("div", { class: "task-head" }, h("span", { class: "task-id", text: t.id }), h("span", { class: "task-agent", text: t.agent })),
          h("div", { class: "task-title", text: t.title }),
          t.tool && t.status === "working" ? h("div", { class: "task-tool", text: t.tool }) : null,
          t.reasons[0] && (t.status === "failed" || t.status === "passed") ? h("div", { class: "task-reason", text: t.reasons[0] }) : null,
          h("div", { class: "task-foot" }, h("span", { text: [elapsed, formatCost(t.cost)].filter(Boolean).join(" · ") }), h("span", { class: "task-goal", text: t.run.goal.slice(0, 60), title: t.run.goal }), t.run.status === "stopped" ? h("span", { class: "badge", text: "stopped" }) : null),
        );
        card.addEventListener("click", () => ctx.openRun(t.run.runId));
        card.addEventListener("keydown", (e) => {
          if (e.key === "Enter") ctx.openRun(t.run.runId);
        });
        list.append(card);
      }
      columns.append(h("div", { class: `col col-${col.key}` }, h("div", { class: "col-head" }, h("span", { text: col.label }), h("span", { class: "count", text: String(mine.length) })), list));
    }
  };
  void load();
  return root;
}

// ── workflows (§8) ─────────────────────────────────────────────

interface InputDef {
  type?: string;
  required?: boolean;
  default?: unknown;
  description?: string;
}

interface WorkflowEntry {
  name: string;
  source: string;
  kind: string;
  scope: string;
  description?: string;
  inputs: Record<string, InputDef>;
  editable: boolean;
}

export function workflowsView(ctx: ViewContext): HTMLElement {
  const missing = needSession(ctx, "Workflows");
  if (missing) return missing;
  const id = ctx.session()!;
  const list = h("div", { class: "wf-list" });
  const detail = h("div", { class: "wf-detail" });
  const newButton = h("button", { type: "button", class: "small" }, icon("plus"), "New workflow");
  const root = h("section", { class: "view wide" }, h("div", { class: "view-head" }, h("h1", { text: "Workflows" }), newButton), h("div", { class: "split" }, list, detail));
  const load = async (first: boolean) => {
    clear(list);
    let r: { available: boolean; workflows: WorkflowEntry[]; skipped: { source: string; reason: string }[]; trusted?: boolean };
    try {
      r = await api.get(`sessions/${id}/workflows`);
    } catch (error) {
      list.append(h("p", { class: "muted", text: (error as Error).message }));
      return;
    }
    if (!r.available) {
      list.append(h("p", { class: "muted", text: "Workflows are not available in this session." }));
      return;
    }
    const groups: Record<string, string> = { project: "This project", user: "Yours", builtin: "Built in" };
    for (const scope of ["project", "user", "builtin"]) {
      const mine = r.workflows.filter((w) => w.scope === scope);
      if (mine.length === 0) continue;
      list.append(h("div", { class: "group", text: groups[scope] }));
      for (const w of mine) {
        const row = h("button", { type: "button", class: "wf-item" }, h("span", { class: "wf-name", text: w.name }), h("span", { class: "wf-desc", text: w.description ?? "" }), h("span", { class: "badge", text: w.kind }));
        row.addEventListener("click", () => {
          for (const x of list.querySelectorAll(".wf-item.active")) x.classList.remove("active");
          row.classList.add("active");
          showWorkflow(id, ctx, detail, w, () => void load(false));
        });
        list.append(row);
      }
    }
    if (r.skipped.length > 0) {
      list.append(h("div", { class: "group", text: "Not loaded" }));
      for (const s of r.skipped) list.append(h("div", { class: "wf-skipped", title: s.source }, h("span", { text: s.source.split("/").pop() ?? s.source }), h("span", { class: "muted", text: s.reason })));
    }
    if (first) detail.append(h("p", { class: "muted", text: "Choose a workflow to run it, or open it in the editor." }));
  };
  newButton.addEventListener("click", () => openEditor(id, ctx, detail, undefined, () => void load(false)));
  void load(true);
  return root;
}

function showWorkflow(sessionId: string, ctx: ViewContext, detail: HTMLElement, w: WorkflowEntry, onSaved: () => void): void {
  clear(detail);
  const form = h("form", { class: "form" });
  const fields: Record<string, HTMLInputElement | HTMLTextAreaElement> = {};
  for (const [name, def] of Object.entries(w.inputs)) {
    const input =
      def.type === "array" || def.type === "object"
        ? h("textarea", { rows: 3, placeholder: def.type === "array" ? '["one", "two"]' : "{ }" })
        : h("input", { type: def.type === "number" ? "number" : "text", ...(def.type === "boolean" ? { placeholder: "true or false" } : {}) });
    if (def.default !== undefined) input.value = typeof def.default === "string" ? def.default : JSON.stringify(def.default);
    fields[name] = input;
    form.append(h("label", null, h("span", { class: "label" }, name, def.required ? h("span", { class: "req", text: " *" }) : null), def.description ? h("span", { class: "help", text: def.description }) : null, input));
  }
  const run = h("button", { type: "submit", class: "primary", text: "Run" });
  const edit = w.editable ? h("button", { type: "button", text: w.kind === "builtin" ? "Copy into the editor" : "Edit" }) : null;
  edit?.addEventListener("click", () => openEditor(sessionId, ctx, detail, w, onSaved));
  form.append(h("div", { class: "row" }, run, edit));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const inputs: Record<string, unknown> = {};
    for (const [name, input] of Object.entries(fields)) {
      const v = input.value.trim();
      if (!v) continue;
      const type = w.inputs[name]?.type;
      if (type === "array" || type === "object") {
        try {
          inputs[name] = JSON.parse(v);
        } catch {
          toast("warning", `${name} must be JSON.`);
          return;
        }
      } else inputs[name] = v;
    }
    run.disabled = true;
    void api
      .post<CommandResult>(`sessions/${sessionId}/workflows/run`, { name: w.name, inputs })
      .then((r) => {
        if (r.run) ctx.openRun(r.run.id);
        else if (r.text) toast(r.level ?? "info", r.text);
      })
      .catch((error: Error) => toast("warning", error.message))
      .finally(() => (run.disabled = false));
  });
  append(detail, [h("h2", { text: w.name }), w.description ? h("p", { text: w.description }) : null, h("p", { class: "muted small", text: `${w.kind} · ${w.source}` }), Object.keys(w.inputs).length === 0 ? h("p", { class: "muted", text: "No inputs." }) : null, form]);
}

const TEMPLATE = `name: my-workflow
description: What this workflow does
inputs:
  goal: { type: string, required: true, description: What to do }
steps:
  - id: plan
    prompt: |
      Make a short plan for: {{ inputs.goal }}
  - id: work
    prompt: |
      Do it, following this plan:
      {{ steps.plan.output }}
`;

function openEditor(sessionId: string, ctx: ViewContext, detail: HTMLElement, w: WorkflowEntry | undefined, onSaved: () => void): void {
  clear(detail);
  const text = h("textarea", { class: "editor", spellcheck: "false", "aria-label": "Workflow YAML", wrap: "off" });
  const gutter = h("div", { class: "gutter", "aria-hidden": "true" });
  const problems = h("ul", { class: "problems" });
  const graph = h("div", { class: "graph" });
  const scope = h("select", null, h("option", { value: "project", text: "This project (.fry/workflows)" }), h("option", { value: "user", text: "Yours (all projects)" }));
  const save = h("button", { type: "button", class: "primary", text: "Save" });
  const status = h("span", { class: "muted small" });
  detail.append(
    h("h2", { text: w ? `Editing ${w.name}` : "New workflow" }),
    h("div", { class: "editor-wrap" }, h("div", { class: "editor-box" }, gutter, text), h("div", { class: "editor-side" }, h("h3", { text: "Steps" }), graph, h("h3", { text: "Problems" }), problems)),
    h("div", { class: "row" }, scope, save, status),
  );
  const lines = () => {
    const n = text.value.split("\n").length;
    gutter.textContent = Array.from({ length: n }, (_, i) => String(i + 1)).join("\n");
  };
  text.addEventListener("scroll", () => (gutter.scrollTop = text.scrollTop));
  text.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const { selectionStart: a, selectionEnd: b } = text;
      text.setRangeText("  ", a, b, "end");
      text.dispatchEvent(new Event("input"));
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastOk = false;
  const validate = async () => {
    const r = await api.post<{ ok: boolean; problems: { text: string; line?: number }[]; steps?: StepNode[] }>(`sessions/${sessionId}/workflows/validate`, { text: text.value }).catch((e: Error) => ({ ok: false, problems: [{ text: e.message }] }) as { ok: boolean; problems: { text: string; line?: number }[]; steps?: StepNode[] });
    lastOk = r.ok;
    clear(problems);
    if (r.ok) problems.append(h("li", { class: "ok", text: "No problems." }));
    for (const p of r.problems) {
      const li = h("li", null, p.line ? h("button", { type: "button", class: "link", text: `line ${p.line}` }) : null, h("span", { text: ` ${p.text}` }));
      li.querySelector("button")?.addEventListener("click", () => goToLine(text, p.line!));
      problems.append(li);
    }
    if (r.steps) {
      clear(graph);
      graph.append(stepGraph(r.steps));
    }
    // With problems, the drawing is of the last version that was right.
    graph.classList.toggle("stale", !r.steps);
    graph.title = r.steps ? "" : "The last valid version";
    save.disabled = !r.ok;
  };
  text.addEventListener("input", () => {
    lines();
    clearTimeout(timer);
    timer = setTimeout(() => void validate(), 350);
  });
  save.addEventListener("click", () => {
    if (!lastOk) return;
    void api
      .put<CommandResult>(`sessions/${sessionId}/workflows/file`, { text: text.value, scope: scope.value })
      .then((r) => {
        toast(r.level ?? "info", r.text ?? "Saved.");
        status.textContent = r.path ? `Saved to ${shortPath(r.path, ctx.info.home)}` : "";
        onSaved();
      })
      .catch((error: Error) => toast("warning", error.message));
  });
  const load = async () => {
    if (w) {
      const r = await api.post<{ found: boolean; text?: string; readOnly?: boolean; note?: string; scope?: string }>(`sessions/${sessionId}/workflows/source`, { name: w.name });
      text.value = r.text || TEMPLATE;
      if (r.scope === "user") scope.value = "user";
      if (r.note) status.textContent = r.note;
    } else text.value = TEMPLATE;
    lines();
    void validate();
    text.focus();
  };
  void load();
}

function goToLine(text: HTMLTextAreaElement, line: number): void {
  const lines = text.value.split("\n");
  const start = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
  text.focus();
  text.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
  const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight) || 18;
  text.scrollTop = Math.max(0, (line - 4) * lineHeight);
}

interface StepNode {
  id: string;
  kind: string;
  label: string;
  children?: StepNode[];
}

/** Steps as nested boxes: one after another down the page, parallel ones side by side. */
function stepGraph(steps: StepNode[], status: Record<string, { status: string; ms?: number; cost?: number; childId?: string }> = {}, prefix = "", onOpen?: (childId: string) => void): HTMLElement {
  const box = h("ol", { class: "steps" });
  for (const s of steps) {
    const path = prefix ? `${prefix}.${s.id}` : s.id;
    const st = findStatus(status, path, s.id);
    const li = h("li", { class: `step ${s.kind} ${st?.status ?? ""}` }, h("div", { class: "step-head" }, h("span", { class: "step-id", text: s.id }), h("span", { class: "step-kind", text: s.kind }), st ? h("span", { class: `step-status ${st.status}`, text: `${st.status}${st.ms ? ` · ${formatDuration(st.ms)}` : ""}${st.cost ? ` · ${formatCost(st.cost)}` : ""}` }) : null), h("div", { class: "step-label", text: s.label }));
    if (st?.childId && onOpen) {
      li.classList.add("clickable");
      li.title = "Open this step's session";
      li.addEventListener("click", (e) => {
        e.stopPropagation();
        onOpen(st.childId!);
      });
    }
    if (s.children) {
      const inner = stepGraph(s.children, status, path, onOpen);
      if (s.kind === "parallel") inner.classList.add("parallel");
      li.append(inner);
    }
    box.append(li);
  }
  return box;
}

function findStatus(status: Record<string, { status: string; ms?: number; cost?: number; childId?: string }>, path: string, id: string) {
  if (status[path]) return status[path];
  // Loops and foreach steps have paths like "fix-loop[1].test": the newest iteration wins.
  const keys = Object.keys(status).filter((k) => k.endsWith(`.${id}`) || k === id || k.replace(/\[\d+\]/g, "") === path);
  return keys.length > 0 ? status[keys.at(-1)!] : undefined;
}

// ── run viewer (§8) ────────────────────────────────────────────

export function runViewer(ctx: ViewContext, runId: string): HTMLElement {
  const head = h("div", { class: "view-head" });
  const body = h("div", { class: "run-body" });
  const root = h("section", { class: "view wide" }, head, body);
  const started = new Map<string, number>();
  const load = async () => {
    const sessionId = ctx.session();
    if (!sessionId) {
      body.replaceChildren(h("p", { class: "muted", text: "Open a session first." }));
      return;
    }
    let r: { found: boolean; id: string; name: string; cwd: string; createdAt: number; live: boolean; events: LoggedEvent[] };
    try {
      r = await api.get(`sessions/${sessionId}/run/${encodeURIComponent(runId)}`);
    } catch (error) {
      body.replaceChildren(h("p", { class: "muted", text: (error as Error).message }));
      return;
    }
    if (!r.found) {
      body.replaceChildren(h("p", { class: "muted", text: "No workflow run with that id." }));
      return;
    }
    const status: Record<string, { status: string; ms?: number; cost?: number; childId?: string }> = {};
    let finished: Extract<LoggedEvent, { type: "workflow.finished" }> | undefined;
    let cost = 0;
    const order: string[] = [];
    for (const e of r.events) {
      if (e.type === "workflow.step") {
        if (e.status === "started") started.set(e.path, e.ts);
        if (!(e.path in status)) order.push(e.path);
        const begin = started.get(e.path);
        status[e.path] = { status: e.status, ...(begin && e.status !== "started" ? { ms: e.ts - begin } : {}), ...(e.usage?.cost ? { cost: e.usage.cost } : {}), ...(e.childId ? { childId: e.childId } : {}) };
        cost += e.usage?.cost ?? 0;
      }
      if (e.type === "workflow.finished") finished = e;
    }
    const state = finished ? finished.status : r.live ? "running" : "stopped";
    const stop = r.live ? h("button", { type: "button", class: "danger small", text: "Stop" }) : null;
    stop?.addEventListener("click", () => void api.post(`sessions/${sessionId}/run/${r.id}`, { action: "stop" }).then(() => toast("info", "Stopping. The run can be resumed later.")));
    const resume = !r.live && state === "stopped" ? h("button", { type: "button", class: "small", text: "Resume" }) : null;
    resume?.addEventListener("click", () => void ctx.chat()?.command(`/workflow resume ${r.id}`));
    head.replaceChildren();
    append(head, [h("h1", { text: `Run: ${r.name}` }), h("span", { class: `status ${state}`, text: state }), h("span", { class: "muted", text: `${formatCost(cost)} · ${shortPath(r.cwd, ctx.info.home)} · ${ago(r.createdAt)}` }), stop ?? resume ?? null]);
    // The run's steps as the engine ran them: paths in order, nested by their dots.
    const tree = pathTree(order);
    body.replaceChildren(stepGraph(tree, status, "", (childId) => ctx.openSession(childId)));
    const waiting = (ctx.chat()?.state?.runApprovals ?? []).filter((a) => a.runId === r.id);
    if (waiting.length > 0) {
      const answer = h("button", { type: "button", class: "primary small", text: "Answer in the session" });
      answer.addEventListener("click", () => ctx.openSession(sessionId));
      body.prepend(h("div", { class: "note warning row" }, h("span", { text: `Waiting for you: ${waiting[0]!.title}` }), answer));
    }
    if (finished?.error) body.append(h("div", { class: "note error", text: finished.error }));
    if (finished?.output !== undefined) body.append(h("h3", { text: "Output" }), markdown(typeof finished.output === "string" ? finished.output : `\`\`\`json\n${JSON.stringify(finished.output, null, 2)}\n\`\`\``));
    if (r.live && root.isConnected) setTimeout(() => void load(), 1000);
  };
  void load();
  return root;
}

function pathTree(paths: string[]): StepNode[] {
  const roots: StepNode[] = [];
  const byPath = new Map<string, StepNode>();
  for (const path of paths) {
    const parts = path.split(".");
    let parentPath = "";
    let siblings = roots;
    parts.forEach((part, i) => {
      const full = parentPath ? `${parentPath}.${part}` : part;
      let node = byPath.get(full);
      if (!node) {
        node = { id: part, kind: i < parts.length - 1 ? "group" : "step", label: "" };
        byPath.set(full, node);
        siblings.push(node);
      }
      if (i < parts.length - 1) node.children ??= [];
      siblings = node.children ?? [];
      parentPath = full;
    });
  }
  return roots;
}

// ── memory and the gateway (§6) ───────────────────────────────

export async function memorySheet(sessionId: string): Promise<void> {
  type Memory = { available: boolean; files: { target: string; path: string; chars: number; cap?: number; entries: string[]; exists: boolean }[] };
  const body = h("div", { class: "memory" });
  const s = sheet("Memory", body, { wide: true });
  const names: Record<string, string> = { user: "About you (USER.md)", memory: "Notes (MEMORY.md)", project: "This project", soul: "Personality (SOUL.md)", fact: "Facts" };
  const draw = async () => {
    let m: Memory;
    try {
      m = await api.get<Memory>(`sessions/${sessionId}/memory`);
    } catch (error) {
      body.replaceChildren(h("p", { text: (error as Error).message }));
      return;
    }
    clear(body);
    if (!m.available) {
      body.append(h("p", { text: "Memory is not available in this session." }));
      return;
    }
    for (const f of m.files) {
      const list = h("ul", { class: "entries" });
      for (const e of f.entries) {
        const remove = h("button", { type: "button", class: "icon-button", title: "Forget this" }, icon("close"));
        remove.addEventListener("click", () => void change({ action: "remove", target: f.target, text: e }));
        list.append(h("li", null, h("span", { text: e }), f.target !== "soul" && f.target !== "fact" ? remove : null));
      }
      const add = h("input", { type: "text", placeholder: f.target === "user" ? "Something about you" : f.target === "project" ? "Something about this project" : "Something to remember" });
      add.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && add.value.trim()) void change({ action: "add", target: f.target, text: add.value.trim() });
      });
      body.append(h("section", null, h("h3", null, names[f.target] ?? f.target, h("span", { class: "muted small", text: ` · ${f.chars}${f.cap ? `/${f.cap}` : ""} characters` })), list, ["user", "memory", "project"].includes(f.target) ? add : null));
    }
    body.append(h("p", { class: "muted small", text: "New sessions see changes; open ones keep the memory they started with." }));
  };
  const change = async (b: Record<string, string>) => {
    const r = await api.post<CommandResult>(`sessions/${sessionId}/memory`, b).catch((e: Error) => ({ level: "warning", text: e.message }) as CommandResult);
    toast(r.level ?? "info", r.text ?? "");
    await draw();
  };
  void s;
  await draw();
}

export async function gatewaySheet(sessionId: string, local: boolean): Promise<void> {
  type Gateway = { available: boolean; status?: { running: boolean; detail: string }; pending?: { code: string; name: string; platform: string; minutesLeft: number }[]; allowed?: { name: string; platform: string; owner: boolean }[]; hasToken?: boolean };
  const body = h("div", { class: "gateway" });
  sheet("Gateway", body);
  const draw = async () => {
    const g = await api.get<Gateway>(`sessions/${sessionId}/gateway`).catch(() => ({ available: false }) as Gateway);
    clear(body);
    if (!g.available) {
      body.append(h("p", { text: "The gateway is not available here." }));
      return;
    }
    body.append(h("p", null, h("strong", { text: g.status?.running ? "Running. " : "Not running. " }), g.status?.detail ?? ""));
    if (!g.hasToken) body.append(h("p", { class: "muted", text: "No Telegram bot is connected. Connect one with /gateway in the terminal." }));
    if ((g.pending ?? []).length > 0) {
      body.append(h("h3", { text: "Waiting to be approved" }));
      for (const p of g.pending ?? []) {
        const approve = h("button", { type: "button", class: "primary small", text: "Approve", disabled: !local });
        approve.addEventListener("click", () => void api.post<CommandResult>(`sessions/${sessionId}/gateway`, { code: p.code }).then((r) => toast(r.level ?? "info", r.text ?? "")).then(draw));
        body.append(h("div", { class: "row" }, h("span", { text: `${p.name} · ${p.platform} · code ${p.code} · ${p.minutesLeft} min left` }), approve));
      }
      if (!local) body.append(h("p", { class: "muted small", text: "Pairing requests can only be approved from this computer." }));
    }
    if ((g.allowed ?? []).length > 0) {
      body.append(h("h3", { text: "People who can use Fry" }));
      body.append(h("ul", null, (g.allowed ?? []).map((u) => h("li", { text: `${u.name} · ${u.platform}${u.owner ? " · owner" : ""}` }))));
    }
  };
  await draw();
}
