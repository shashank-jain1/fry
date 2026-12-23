/** What a page looks like in words: its accessibility tree as short lines, in the style of live control. */

interface AxValue {
  value?: unknown;
}

export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  description?: AxValue;
  properties?: { name: string; value: AxValue }[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

export interface PageElement {
  ref: string;
  role: string;
  name: string;
  node: number;
}

/** Roles a reference is worth having for: something can be done with them. */
const USABLE = new Set(["button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider", "spinbutton", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "Date", "DateTime", "ColorWell", "InputTime", "DisclosureTriangle"]);
/** Boxes that say nothing by themselves. */
const PLAIN = new Set(["none", "generic", "presentation", "RootWebArea", "InlineTextBox", "LineBreak", "ListMarker", "paragraph", "Section", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "rowgroup", "LabelText", "strong", "emphasis"]);
const STATES = ["focused", "checked", "pressed", "selected", "expanded", "disabled", "invalid", "required"];
const TEXT = 200;

/** References stay with their element for as long as the page is open. */
export class PageRefs {
  private readonly refs = new Map<number, string>();
  private next = 1;

  for(node: number): string {
    let ref = this.refs.get(node);
    if (!ref) this.refs.set(node, (ref = `e${this.next++}`));
    return ref;
  }
}

export function pageTree(nodes: readonly AxNode[], refs: PageRefs): { lines: string[]; elements: Map<string, PageElement> } {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const elements = new Map<string, PageElement>();
  const lines: string[] = [];
  const words = (v: AxValue | undefined) => String(v?.value ?? "").replace(/\s+/g, " ").trim();
  const short = (t: string) => (t.length > TEXT ? `${t.slice(0, TEXT)}…` : t);

  const visit = (node: AxNode, depth: number, under: string): void => {
    const children = (node.childIds ?? []).map((id) => byId.get(id)).filter((c): c is AxNode => c !== undefined);
    const role = words(node.role);
    const name = words(node.name);
    let next = depth;
    let label = under;
    if (!node.ignored) {
      if (role === "StaticText") {
        // A button's text is its name already.
        if (name && !under.includes(name)) lines.push(`${"  ".repeat(depth)}"${short(name)}"`);
        return;
      }
      const usable = USABLE.has(role) && node.backendDOMNodeId !== undefined;
      if (usable || (!PLAIN.has(role) && (name || role === "table" || role === "row" || role === "dialog" || role === "alert"))) {
        const states = (node.properties ?? []).flatMap((p) => {
          const v = p.value?.value;
          if (!STATES.includes(p.name) || v === false || v === "false" || v === undefined) return p.name === "expanded" && v === false ? ["collapsed"] : [];
          return [p.name];
        });
        const value = words(node.value);
        const ref = usable ? refs.for(node.backendDOMNodeId!) : "";
        if (usable) elements.set(ref, { ref, role, name, node: node.backendDOMNodeId! });
        lines.push(`${"  ".repeat(depth)}${ref ? `${ref} ` : ""}${role}${name ? ` "${short(name)}"` : ""}${value && value !== name ? ` = "${short(value)}"` : ""}${states.length > 0 ? ` (${states.join(", ")})` : ""}`);
        next = depth + 1;
        label = name;
      }
    }
    for (const c of children) visit(c, next, label);
  };
  const children = new Set(nodes.flatMap((n) => n.childIds ?? []));
  for (const root of nodes.filter((n) => !children.has(n.nodeId))) visit(root, 0, "");
  return { lines, elements };
}
