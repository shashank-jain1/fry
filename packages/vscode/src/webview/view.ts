/**
 * The Fry view inside VS Code (Phase 7 §11). It draws the state the extension sends and posts
 * back what the user does. Markdown and terminal output use the web client's renderer.
 */
import { h, markdown, terminal } from "../../../web/src/dom.js";
import type { ChatItem, ChatState, PendingPermission, ToolContent } from "../state.js";

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const saved = (vscode.getState() ?? {}) as { draft?: string };

const head = h("header", { class: "head" });
const planEl = h("section", { class: "plan hidden" });
const list = h("div", { class: "items", role: "log", "aria-live": "polite" });
const scroller = h("div", { class: "scroller" }, list);
const asks = h("div", { class: "asks" });
const input = h("textarea", { class: "input", rows: 2, placeholder: "Ask Fry… (Enter to send, Shift+Enter for a new line)", "aria-label": "Message" });
const send = h("button", { type: "button", class: "send", text: "Send" });
const status = h("div", { class: "status" });
document.body.append(head, planEl, scroller, asks, h("div", { class: "composer" }, input, send), status);
input.value = saved.draft ?? "";

let state: ChatState | undefined;
let stick = true;
const drawn = new Map<number, { el: HTMLElement; sig: string }>();

scroller.addEventListener("scroll", () => {
  stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
});

// Links open in the browser through the extension, never inside the view.
document.addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest("a");
  if (!a) return;
  e.preventDefault();
  vscode.postMessage({ type: "open", url: a.href });
});

function submit(): void {
  const text = input.value.trim();
  if (!text) return;
  if (state?.busy) return;
  vscode.postMessage({ type: "prompt", text });
  input.value = "";
  vscode.setState({ draft: "" });
  stick = true;
}

send.addEventListener("click", () => (state?.busy ? vscode.postMessage({ type: "cancel" }) : submit()));
input.addEventListener("input", () => vscode.setState({ draft: input.value }));
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  } else if (e.key === "Escape" && state?.busy) vscode.postMessage({ type: "cancel" });
});

window.addEventListener("message", (e: MessageEvent<{ type: string; state?: ChatState }>) => {
  if (e.data.type === "state" && e.data.state) {
    state = e.data.state;
    render();
  }
});
vscode.postMessage({ type: "ready" });

function render(): void {
  const s = state!;
  renderHead(s);
  renderPlan(s);
  // Items keep their element while their content is the same: long chats redraw cheaply.
  const seen = new Set<number>();
  let prev: HTMLElement | undefined;
  for (const item of s.items) {
    seen.add(item.id);
    const sig = JSON.stringify(item);
    let entry = drawn.get(item.id);
    if (!entry || entry.sig !== sig) {
      const el = renderItem(item, s);
      if (entry) entry.el.replaceWith(el);
      entry = { el, sig };
      drawn.set(item.id, entry);
    }
    if (entry.el.previousElementSibling !== (prev ?? null) || entry.el.parentElement !== list) {
      if (prev) prev.after(entry.el);
      else list.prepend(entry.el);
    }
    prev = entry.el;
  }
  for (const [id, entry] of drawn) {
    if (!seen.has(id)) {
      entry.el.remove();
      drawn.delete(id);
    }
  }
  if (s.items.length === 0) list.replaceChildren(h("p", { class: "empty", text: s.status === "starting" ? "Starting Fry…" : `Fry is working in ${s.cwd}. Ask it anything about this folder.` }));
  else list.querySelector(":scope > .empty")?.remove();
  renderAsks(s.permissions);
  send.textContent = s.busy ? "Stop" : "Send";
  send.classList.toggle("stop", s.busy);
  input.disabled = s.status !== "ready";
  status.replaceChildren(h("span", { text: s.busy ? "Working… (Esc to stop)" : s.status === "ready" ? "Ready" : s.status === "starting" ? "Starting…" : "Not running" }));
  if (stick) scroller.scrollTop = scroller.scrollHeight;
}

function renderHead(s: ChatState): void {
  const parts: (Node | string)[] = [h("span", { class: "title", text: s.agent ?? "Fry" })];
  if (s.modes.length > 0) {
    const select = h("select", { class: "mode", title: "Permission mode", "aria-label": "Permission mode" });
    for (const m of s.modes) select.append(h("option", { value: m.id, text: m.name, ...(m.description ? { title: m.description } : {}) }));
    select.value = s.mode ?? "";
    select.disabled = s.busy;
    select.addEventListener("change", () => vscode.postMessage({ type: "mode", id: select.value }));
    parts.push(select);
  }
  const fresh = h("button", { type: "button", class: "ghost", title: "New session", text: "New" });
  fresh.addEventListener("click", () => vscode.postMessage({ type: "new" }));
  parts.push(fresh);
  head.replaceChildren(...parts);
}

function renderPlan(s: ChatState): void {
  planEl.classList.toggle("hidden", s.plan.length === 0);
  if (s.plan.length === 0) return;
  const done = s.plan.filter((p) => p.status === "completed").length;
  planEl.replaceChildren(
    h("div", { class: "plan-head", text: `Plan · ${done}/${s.plan.length}` }),
    h(
      "ul",
      null,
      s.plan.map((p) => h("li", { class: p.status }, h("span", { class: "mark", text: p.status === "completed" ? "✓" : p.status === "in_progress" ? "◐" : "○" }), h("span", { text: p.content }))),
    ),
  );
}

function renderItem(item: ChatItem, s: ChatState): HTMLElement {
  switch (item.kind) {
    case "user":
      return h("div", { class: "user" }, h("div", { class: "bubble", text: item.text }));
    case "agent": {
      const el = h("div", { class: "agent" });
      if (item.thought) {
        const details = h("details", { class: "thought" }, h("summary", { text: "Thinking" }), h("div", { class: "thought-text", text: item.thought }));
        el.append(details);
      }
      if (item.text) el.append(markdown(item.text));
      return el;
    }
    case "tool": {
      const waiting = s.permissions.some((p) => p.callId === item.callId);
      const status = waiting ? "waiting" : item.status;
      const card = h("div", { class: `tool ${status}` });
      card.append(h("div", { class: "tool-head" }, h("span", { class: `dot ${status}` }), h("span", { class: "kind", text: item.toolKind }), h("span", { class: "tool-title", text: item.title, title: item.title })));
      for (const c of item.content) card.append(renderContent(c));
      return card;
    }
    case "notice":
      return h("div", { class: `notice ${item.level}`, text: item.text });
  }
}

function renderContent(c: ToolContent): HTMLElement {
  if (c.type === "diff") return diffBlock(c.path, c.oldText, c.newText);
  if (c.type === "terminal") return h("div", { class: "muted", text: `Terminal ${c.terminalId}` });
  const text = c.text.length > 6000 ? `${c.text.slice(0, 6000)}\n… (${c.text.length - 6000} more characters)` : c.text;
  const details = h("details", { class: "output" }, h("summary", { text: `${text.split("\n").length} lines` }), terminal(text));
  return details;
}

/** Old and new text as removed and added lines, around what they share at both ends. */
function diffBlock(path: string, oldText: string | null, newText: string): HTMLElement {
  const a = oldText === null ? [] : oldText.split("\n");
  const b = newText.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const rows: HTMLElement[] = [];
  const ctx = (line: string) => rows.push(h("div", { class: "ctx", text: ` ${line}` }));
  for (const line of a.slice(Math.max(0, start - 2), start)) ctx(line);
  for (const line of a.slice(start, endA)) rows.push(h("div", { class: "del", text: `-${line}` }));
  for (const line of b.slice(start, endB)) rows.push(h("div", { class: "add", text: `+${line}` }));
  for (const line of b.slice(endB, endB + 2)) ctx(line);
  const shown = rows.slice(0, 80);
  return h("div", { class: "diff" }, h("div", { class: "path", text: `${oldText === null ? "new file " : ""}${path}` }), h("pre", null, shown), rows.length > 80 ? h("div", { class: "muted", text: `${rows.length - 80} more lines` }) : null);
}

function renderAsks(list: PendingPermission[]): void {
  if (list.length === 0) {
    asks.replaceChildren();
    return;
  }
  const req = list[0]!;
  const buttons = req.options.map((o) => {
    const b = h("button", { type: "button", class: o.kind.startsWith("allow") ? "allow" : "deny", text: o.name });
    b.addEventListener("click", () => vscode.postMessage({ type: "answer", id: req.id, optionId: o.optionId }));
    return b;
  });
  asks.replaceChildren(h("div", { class: "ask", role: "alertdialog" }, h("div", { class: "ask-title" }, "Fry asks to: ", h("code", { text: req.title })), list.length > 1 ? h("div", { class: "muted", text: `and ${list.length - 1} more` }) : null, h("div", { class: "ask-buttons" }, buttons)));
}
