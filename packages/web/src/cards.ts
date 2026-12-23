import { stripAnsi } from "./ansi.js";
import { codeBlock, diffView, h, icon, markdown, StreamingMarkdown, terminal } from "./dom.js";
import { formatCost, formatDuration, type Item, toolTitle } from "./model.js";

/** How each transcript item is drawn (Phase 7 §5.2). */

export interface CardOptions {
  showThinking: boolean;
  /** Open a child session (a subagent) or a workflow run read-only. */
  openSession(id: string): void;
  openRun(id: string): void;
}

const streamers = new WeakMap<object, StreamingMarkdown>();

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** Output lines without the status notes the bash tool adds for the model ("[exit code 1]"). */
function shellOutput(text: string): string {
  const lines = stripAnsi(text).split("\n");
  while (lines.length > 0 && (lines.at(-1)!.trim() === "" || /^\[[^\]]*\]$/.test(lines.at(-1)!.trim()))) lines.pop();
  return lines.filter((l) => l.trim() !== "(no output)").join("\n");
}

function lastLines(text: string, n: number): string {
  const lines = text.split("\n");
  return lines.slice(-n).join("\n");
}

function details(summary: Node | string, body: Node, open = false): HTMLDetailsElement {
  const d = h("details", open ? { open: true } : null, h("summary", null, summary), body);
  return d;
}

export function renderItem(item: Item, opts: CardOptions): HTMLElement {
  switch (item.kind) {
    case "user":
      return h("div", { class: "msg user" }, h("div", { class: "bubble" }, userText(item.text)));
    case "assistant":
      return assistant(item, opts);
    case "tool":
      return toolCard(item, opts);
    case "agent-tool":
      return agentToolCard(item.tool);
    case "shell":
      return shellCard(item);
    case "notice":
      return h("div", { class: `note ${item.level}` }, item.source ? h("span", { class: "source", text: `${item.source}: ` }) : null, h("span", { text: item.text }));
    case "marker":
      return h("div", { class: "marker", text: item.text });
    case "proof":
      return h("details", { class: `proof ${item.tone}` }, h("summary", { text: item.text }), h("pre", { text: item.detail }));
    case "workflow": {
      const open = h("button", { class: "link", type: "button", text: "Open the run" });
      open.addEventListener("click", () => opts.openRun(item.runId));
      return h(
        "div",
        { class: `card workflow ${item.status}` },
        h("div", { class: "card-head" }, h("span", { class: "tool-name", text: "workflow" }), h("span", { class: "title", text: item.name }), h("span", { class: `status ${item.status}`, text: item.status }), h("span", { class: "meta", text: formatCost(item.cost) })),
        item.error ? h("div", { class: "card-error", text: item.error }) : null,
        item.output ? details("Output", markdown(item.output.slice(0, 20_000))) : null,
        h("div", { class: "card-foot" }, open),
      );
    }
  }
}

/** A user message: an expanded command shows as what was typed, with the expansion folded. */
function userText(text: string): Node {
  const cmd = /^(.*?)\n\n<command-expansion name="[^"]*">\n([\s\S]*)\n<\/command-expansion>([\s\S]*)$/.exec(text);
  if (cmd) return h("div", null, h("div", { class: "typed", text: cmd[1] }), details("What the command sent", h("pre", { class: "plain", text: cmd[2] })));
  const files = text.indexOf("\n\n<attached-file");
  if (files > 0) return h("div", null, h("div", { class: "typed", text: text.slice(0, files) }), details("Attached files", h("pre", { class: "plain", text: text.slice(files + 2) })));
  return h("div", { class: "typed", text });
}

function assistant(item: Extract<Item, { kind: "assistant" }>, opts: CardOptions): HTMLElement {
  const el = h("div", { class: `msg assistant${item.streaming ? " streaming" : ""}` });
  if (item.thinking) {
    const label = item.thinkingMs ? `Thought for ${formatDuration(item.thinkingMs)}` : item.streaming && !item.text ? "Thinking…" : "Thinking";
    el.appendChild(details(h("span", { class: "thinking-label", text: label }), h("div", { class: "thinking" }, markdown(item.thinking)), opts.showThinking));
  }
  if (item.text) {
    if (item.streaming) {
      let s = streamers.get(item);
      if (!s) {
        s = new StreamingMarkdown();
        streamers.set(item, s);
      }
      s.update(item.text);
      el.appendChild(s.el);
    } else el.appendChild(markdown(item.text));
  } else if (item.streaming && !item.thinking) el.appendChild(h("div", { class: "dots", "aria-label": "Writing" }, h("span"), h("span"), h("span")));
  if (item.error) el.appendChild(h("div", { class: "note error", text: item.error }));
  return el;
}

const STATUS_TEXT: Record<string, string> = { writing: "writing", waiting: "waiting for you", running: "running", done: "", error: "failed" };

function toolCard(item: Extract<Item, { kind: "tool" }>, opts: CardOptions): HTMLElement {
  const { name, args, result } = item;
  const d = result?.details ?? {};
  const title = toolTitle(name, args) || str(d.path) || str(d.command);
  const state = item.asking ? "waiting" : item.status;
  const head = h(
    "div",
    { class: "card-head" },
    h("span", { class: `dot ${state}` }),
    h("span", { class: "tool-name", text: name || "tool" }),
    h("span", { class: "title", text: title, title }),
    diffBadge(d),
    h("span", { class: "meta", text: result ? formatDuration(result.durationMs) : (STATUS_TEXT[state] ?? "") }),
  );
  const card = h("div", { class: `card tool ${name} ${state}` }, head);
  const body = toolBody(item, opts);
  if (body) card.appendChild(body);
  const badges = h("div", { class: "card-badges" });
  if (item.review) {
    const r = item.review;
    badges.appendChild(h("span", { class: `badge review ${r.decision}`, title: r.reason, text: r.skipped ? `guardian: ${r.skipped === "memo" ? "allowed before" : "skipped"}` : `guardian: ${r.decision}, ${r.risk} risk` }));
    if (!r.skipped && r.reason) badges.appendChild(h("span", { class: "badge-text", text: r.reason }));
  }
  if (item.decision && item.decision.by !== "mode") {
    const dd = item.decision;
    const text = dd.decision === "deny" ? `denied${dd.by === "user" ? " by you" : dd.by === "floor" ? " (never allowed)" : dd.rule ? ` by ${dd.rule}` : ` by ${dd.by}`}` : dd.by === "user" ? (dd.rule ? `allowed for this session (${dd.rule})` : "allowed by you") : dd.rule ? `allowed by ${dd.rule}` : `allowed by ${dd.by}`;
    badges.appendChild(h("span", { class: `badge decision ${dd.decision}`, text }));
    if (dd.feedback) badges.appendChild(h("span", { class: "badge-text", text: `“${dd.feedback}”` }));
  }
  if (badges.childNodes.length > 0) card.appendChild(badges);
  return card;
}

function diffBadge(d: Record<string, unknown>): Node | null {
  const diff = obj(d.diff);
  if (!diff) return null;
  const added = num(diff.added) ?? 0;
  const removed = num(diff.removed) ?? 0;
  return h("span", { class: "diffstat" }, h("span", { class: "add", text: `+${added}` }), h("span", { class: "del", text: `−${removed}` }));
}

function toolBody(item: Extract<Item, { kind: "tool" }>, opts: CardOptions): Node | null {
  const { name, result, args } = item;
  const d = result?.details ?? {};
  if (!result) {
    if (item.output) return terminal(lastLines(item.output, 200));
    if (name === "write" && typeof args.content === "string" && item.asking) return codeBlock(args.content.slice(0, 4000), str(args.path).split(".").pop() ?? "");
    return null;
  }
  const diff = obj(d.diff);
  if (Array.isArray(d.files)) return h("div", { class: "card-body" }, ...d.files.map((f) => h("div", { class: "file-diff" }, h("div", { class: "file-name", text: str(obj(f)?.path) }), diffView((obj(f)?.diff ?? { hunks: [] }) as never))));
  if (diff) return h("div", { class: "card-body" }, diffView(diff as never), result.isError ? h("div", { class: "card-error", text: result.content.slice(0, 2000) }) : null);
  if (name === "bash") {
    const output = shellOutput(result.content);
    const exit = d.exitCode;
    const status = d.background ? `running in the background (job ${str(d.jobId)})` : d.timedOut ? "timed out" : d.interrupted ? "interrupted" : typeof exit === "number" && exit !== 0 ? `exit code ${exit}` : "";
    if (!output && !status) return null;
    const out = terminal(output || "(no output)");
    return h("div", { class: "card-body" }, status ? h("div", { class: `exit${result.isError ? " bad" : ""}`, text: status }) : null, output.split("\n").length > 3 && !result.isError ? details(`${output.split("\n").length} lines of output`, out) : out);
  }
  if (name === "task") {
    const childId = str(d.childId);
    const open = childId ? h("button", { class: "link", type: "button", text: "Open the subagent's session" }) : null;
    open?.addEventListener("click", () => opts.openSession(childId));
    return h("div", { class: "card-body" }, item.output ? details("Steps", terminal(item.output)) : null, details("Result", markdown(result.content.slice(0, 20_000)), result.isError), open);
  }
  if (name === "todo") return null;
  if (result.isError) return h("div", { class: "card-body" }, h("div", { class: "card-error", text: result.content.slice(0, 4000) }));
  const content = result.content;
  if (!content.trim()) return null;
  const lines = content.split("\n").length;
  return h("div", { class: "card-body" }, details(`${lines} line${lines === 1 ? "" : "s"}`, h("pre", { class: "plain", text: content.slice(0, 40_000) })));
}

function agentToolCard(tool: Extract<Item, { kind: "agent-tool" }>["tool"]): HTMLElement {
  const state = tool.status === "completed" ? "done" : tool.status === "failed" ? "error" : tool.status === "pending" ? "waiting" : "running";
  const card = h(
    "div",
    { class: `card tool agent ${state}` },
    h("div", { class: "card-head" }, h("span", { class: `dot ${state}` }), h("span", { class: "tool-name", text: tool.kind }), h("span", { class: "title", text: tool.title, title: tool.title }), h("span", { class: "meta", text: tool.status === "in_progress" ? "running" : "" })),
  );
  const body = h("div", { class: "card-body" });
  for (const c of tool.content ?? []) {
    if (c.type === "diff") {
      const oldLines = (c.oldText ?? "").split("\n");
      const newLines = c.newText.split("\n");
      body.appendChild(h("div", { class: "path", text: c.path }));
      body.appendChild(diffView({ hunks: [[...(c.oldText ? oldLines.map((t, i) => ({ kind: "del" as const, oldNo: i + 1, text: t })) : []), ...newLines.map((t, i) => ({ kind: "add" as const, newNo: i + 1, text: t }))]] }, 30));
    } else if (c.text.trim()) body.appendChild(details(`${c.text.split("\n").length} lines`, terminal(c.text.slice(0, 20_000)), tool.status === "failed"));
  }
  if (body.childNodes.length > 0) card.appendChild(body);
  return card;
}

function shellCard(item: Extract<Item, { kind: "shell" }>): HTMLElement {
  const state = item.running ? "running" : item.exitCode === 0 ? "done" : "error";
  return h(
    "div",
    { class: `card tool shell you ${state}` },
    h("div", { class: "card-head" }, h("span", { class: `dot ${state}` }), h("span", { class: "tool-name", text: "you ran" }), h("span", { class: "title", text: `$ ${item.command}` }), h("span", { class: "meta", text: item.running ? "running" : item.exitCode === 0 ? "" : `exit code ${item.exitCode ?? "?"}` })),
    item.output ? h("div", { class: "card-body" }, terminal(lastLines(item.output, 400))) : null,
  );
}

export { icon };
