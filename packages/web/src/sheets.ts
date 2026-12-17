import { clear, h, icon } from "./dom.js";

/** Overlays: toasts, menus, searchable pickers and side sheets. */

const toasts = () => document.getElementById("toasts") ?? document.body.appendChild(h("div", { id: "toasts", role: "status", "aria-live": "polite" }));

export function toast(level: "info" | "warning" | "error" | "success", text: string, ms = 5000): void {
  const el = h("div", { class: `toast ${level}` }, h("span", { text }), h("button", { class: "x", type: "button", title: "Close", onclick: () => el.remove() }, icon("close")));
  toasts().appendChild(el);
  if (ms > 0) setTimeout(() => el.remove(), ms);
}

let openLayer: { close(): void } | undefined;

/** Close whatever menu, picker or sheet is open. Returns true if one was. */
export function closeLayer(): boolean {
  if (!openLayer) return false;
  openLayer.close();
  return true;
}

export function layerOpen(): boolean {
  return openLayer !== undefined;
}

function scrim(onClose: () => void): HTMLElement {
  const s = h("div", { class: "scrim" });
  s.addEventListener("mousedown", (e) => {
    if (e.target === s) onClose();
  });
  return s;
}

export interface PickItem {
  value: string;
  label: string;
  detail?: string;
  group?: string;
  /** Greyed and not chosen on Enter; still shown with its detail. */
  disabled?: boolean;
  badge?: string;
}

/**
 * A searchable list, like the TUI's pickers: type to filter, arrows to move, Enter to choose.
 * `onPick` may return false to keep the picker open.
 */
export function picker(opts: { title: string; items: PickItem[]; placeholder?: string; selected?: string; onPick: (item: PickItem) => void | boolean | Promise<void | boolean>; footer?: Node; onPreview?: (item: PickItem | undefined) => void }): void {
  closeLayer();
  const input = h("input", { class: "pick-input", type: "text", placeholder: opts.placeholder ?? "Type to filter", "aria-label": opts.title, autocomplete: "off", spellcheck: "false" });
  const list = h("div", { class: "pick-list", role: "listbox" });
  let shown: PickItem[] = [];
  let index = 0;
  const close = () => {
    root.remove();
    openLayer = undefined;
    opts.onPreview?.(undefined);
  };
  const render = () => {
    const q = input.value.trim().toLowerCase();
    shown = opts.items.filter((i) => !q || `${i.label} ${i.detail ?? ""} ${i.group ?? ""}`.toLowerCase().includes(q));
    index = Math.min(index, Math.max(0, shown.length - 1));
    clear(list);
    let group: string | undefined;
    shown.forEach((item, i) => {
      if (item.group && item.group !== group) {
        group = item.group;
        list.appendChild(h("div", { class: "pick-group", text: group }));
      }
      const row = h(
        "div",
        { class: `pick-item${i === index ? " active" : ""}${item.disabled ? " disabled" : ""}`, role: "option", "aria-selected": i === index ? "true" : "false" },
        h("div", { class: "pick-label" }, h("span", { text: item.label }), item.badge ? h("span", { class: "badge", text: item.badge }) : null),
        item.detail ? h("div", { class: "pick-detail", text: item.detail }) : null,
      );
      row.addEventListener("mousemove", () => {
        if (index !== i) {
          index = i;
          highlight();
        }
      });
      row.addEventListener("click", () => void choose(item));
      list.appendChild(row);
    });
    if (shown.length === 0) list.appendChild(h("div", { class: "pick-empty", text: "Nothing matches." }));
    highlight();
  };
  const highlight = () => {
    const rows = list.querySelectorAll(".pick-item");
    rows.forEach((r, i) => {
      r.classList.toggle("active", i === index);
      r.setAttribute("aria-selected", i === index ? "true" : "false");
    });
    (rows[index] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
    opts.onPreview?.(shown[index]);
  };
  const choose = async (item: PickItem | undefined) => {
    if (!item || item.disabled) return;
    const keep = await opts.onPick(item);
    if (keep !== false) close();
  };
  input.addEventListener("input", () => {
    index = 0;
    render();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") index = Math.min(shown.length - 1, index + 1);
    else if (e.key === "ArrowUp") index = Math.max(0, index - 1);
    else if (e.key === "Enter") {
      e.preventDefault();
      void choose(shown[index]);
      return;
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    } else return;
    e.preventDefault();
    highlight();
  });
  const panel = h("div", { class: "picker", role: "dialog", "aria-label": opts.title }, h("div", { class: "pick-title", text: opts.title }), input, list, opts.footer ?? null);
  const root = scrim(close);
  root.appendChild(panel);
  document.body.appendChild(root);
  openLayer = { close };
  if (opts.selected) index = Math.max(0, opts.items.findIndex((i) => i.value === opts.selected));
  render();
  input.focus();
}

/** A small menu next to an element. */
export function menu(anchor: HTMLElement, items: { label: string; detail?: string; checked?: boolean; onClick: () => void }[]): void {
  closeLayer();
  const close = () => {
    root.remove();
    openLayer = undefined;
  };
  const box = h("div", { class: "menu", role: "menu" });
  for (const item of items) {
    const b = h("button", { class: `menu-item${item.checked ? " checked" : ""}`, role: "menuitemradio", "aria-checked": item.checked ? "true" : "false", type: "button" }, h("span", { class: "check", text: item.checked ? "●" : "" }), h("span", { class: "menu-label", text: item.label }), item.detail ? h("span", { class: "menu-detail", text: item.detail }) : null);
    b.addEventListener("click", () => {
      close();
      item.onClick();
    });
    box.appendChild(b);
  }
  const root = scrim(close);
  root.classList.add("clear");
  root.appendChild(box);
  document.body.appendChild(root);
  const r = anchor.getBoundingClientRect();
  const below = r.bottom + 6 + box.offsetHeight < window.innerHeight;
  box.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - box.offsetWidth - 8))}px`;
  box.style.top = below ? `${r.bottom + 6}px` : `${Math.max(8, r.top - box.offsetHeight - 6)}px`;
  openLayer = { close };
  (box.querySelector(".checked") as HTMLElement | null ?? (box.firstElementChild as HTMLElement | null))?.focus();
  box.addEventListener("keydown", (e) => {
    const buttons = [...box.querySelectorAll<HTMLButtonElement>("button")];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") buttons[(at + 1) % buttons.length]?.focus();
    else if (e.key === "ArrowUp") buttons[(at - 1 + buttons.length) % buttons.length]?.focus();
    else if (e.key === "Escape") close();
    else return;
    e.preventDefault();
  });
}

/** A sheet from the right: reports, memory, the gateway, keys. */
export function sheet(title: string, body: Node, opts: { wide?: boolean; onClose?: () => void } = {}): { close(): void; body: HTMLElement } {
  closeLayer();
  const close = () => {
    root.remove();
    openLayer = undefined;
    opts.onClose?.();
  };
  const content = h("div", { class: "sheet-body" }, body);
  const panel = h(
    "div",
    { class: `sheet${opts.wide ? " wide" : ""}`, role: "dialog", "aria-label": title },
    h("div", { class: "sheet-head" }, h("h2", { text: title }), h("button", { class: "icon-button", type: "button", title: "Close (Esc)", onclick: close }, icon("close"))),
    content,
  );
  const root = scrim(close);
  root.appendChild(panel);
  document.body.appendChild(root);
  openLayer = { close };
  (panel.querySelector("input, textarea, button:not(.icon-button)") as HTMLElement | null)?.focus();
  return { close, body: content };
}

/** Plain report text, as the TUI prints it, in a sheet. */
export function report(title: string, text: string): void {
  sheet(title, h("pre", { class: "report", text }));
}
