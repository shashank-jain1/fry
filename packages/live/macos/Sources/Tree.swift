// An app's elements as plain data, and the elements behind them, kept for the next action.
import AppKit
import ApplicationServices

let MAX_NODES = 2000
let MAX_DEPTH = 60
let TEXT_CHARS = 200
/// The longest one look may take: a slow app gives what it has by then.
let TREE_SECONDS = 2.5

/// Where a name came from, so it can be read again before acting.
enum NameSource {
  case own
  /// The text beside it.
  case label(AXUIElement)
  /// The first texts inside it, for rows and cells.
  case contents
}

final class Node {
  let element: AXUIElement
  let path: [Int]
  let axRole: String
  let role: String
  var name: String
  var source = NameSource.own
  let frame: CGRect?
  var data: JSON = [:]
  var children: [Node] = []

  init(_ element: AXUIElement, _ path: [Int], _ a: Attributes) {
    self.element = element
    self.path = path
    axRole = a.string(kAXRoleAttribute)
    role = commonRole(axRole, a.string(kAXSubroleAttribute))
    name = directName(a)
    frame = a.frame
  }

  var json: JSON {
    var out = data
    out["path"] = path
    out["role"] = role
    out["name"] = name
    if !children.isEmpty { out["children"] = children.map(\.json) }
    return out
  }

  /// The first few texts inside, for naming a row.
  func texts(_ limit: Int = 3) -> [String] {
    var out: [String] = []
    func walk(_ n: Node) {
      for c in n.children where out.count < limit {
        if c.axRole == "AXCell", !c.name.isEmpty {
          if !out.contains(c.name) { out.append(c.name) }
        } else if (c.role == "label" || c.role == "link" || c.role == "text"), !c.name.isEmpty || c.data["text"] != nil {
          let t = c.role == "text" ? (c.data["text"] as? String ?? c.name) : c.name
          if !t.isEmpty, !out.contains(t) { out.append(t) }
        } else { walk(c) }
      }
    }
    walk(self)
    return out
  }
}

/// Reads one app. `budget` is how many elements it may still read.
final class TreeReader {
  var budget: Int
  let deadline: Double
  var truncated = false
  private(set) var messages = 0

  init(budget: Int, seconds: Double = TREE_SECONDS) {
    self.budget = budget
    deadline = now() + seconds
  }

  func read(_ element: AXUIElement, path: [Int], window: CGRect?, depth: Int) -> Node? {
    guard budget > 0, now() < deadline else {
      truncated = true
      return nil
    }
    budget -= 1
    messages += 1
    guard let a = try? Attributes(element) else { return nil }
    let axRole = a.string(kAXRoleAttribute)
    if skippedRoles.contains(axRole) { return nil }
    let node = Node(element, path, a)
    let isWindow = axRole == "AXWindow" || axRole == "AXSheet"
    let origin = axRole == "AXWindow" ? (node.frame ?? window) : window
    describe(node, a, origin)
    if isWindow, a.bool(kAXMinimizedAttribute) == true { return node }
    guard depth < MAX_DEPTH, let kids = childElements(node) else { return node }
    for (i, child) in kids.enumerated() {
      if budget <= 0 || now() >= deadline {
        truncated = true
        node.data["truncated"] = true
        break
      }
      if let c = read(child, path: path + [i], window: origin, depth: depth + 1) { node.children.append(c) }
    }
    nameFromChildren(node)
    // A row with one cell is that cell: its contents are shown once.
    if axRole == "AXRow", node.children.count == 1, let cell = node.children.first, cell.axRole == "AXCell" { node.children = cell.children }
    // Every cell of a list that has the focus says it has it.
    if axRole == "AXCell", let states = node.data["states"] as? [String] { node.data["states"] = states.filter { $0 != "focused" } }
    labelFields(node)
    return node
  }

  private func describe(_ node: Node, _ a: Attributes, _ window: CGRect?) {
    var states: [String] = []
    if a.bool(kAXEnabledAttribute) != false { states.append("sensitive") }
    if a.bool(kAXFocusedAttribute) == true { states.append("focused") }
    if a.bool(kAXSelectedAttribute) == true { states.append("selected") }
    if a.bool(kAXExpandedAttribute) == true || a.bool("AXDisclosing") == true { states.append("expanded") }
    if a.bool("AXModal") == true { states.append("modal") }
    if !a.string("AXMenuItemMarkChar").isEmpty { states.append("checked") }
    let value = a[kAXValueAttribute]
    if ["AXCheckBox", "AXRadioButton"].contains(node.axRole), (value as? NSNumber)?.intValue == 1 { states.append(node.role == "page tab" ? "selected" : node.role == "toggle button" ? "pressed" : "checked") }
    if node.axRole == "AXDisclosureTriangle", (value as? NSNumber)?.intValue == 1 { states.append("expanded") }

    if node.role == "password text" {
      node.data["password"] = true
    } else if isText(node.axRole) || node.axRole == "AXPopUpButton" {
      if let t = text(value) {
        node.data["text"] = String(t.prefix(TEXT_CHARS))
        if t.count > TEXT_CHARS { node.data["textLength"] = t.count }
      }
      if isText(node.axRole) {
        messages += 1
        if settable(node.element, kAXValueAttribute) || settable(node.element, kAXSelectedTextAttribute) {
          node.data["editable"] = true
          states.append("editable")
        }
      }
    } else if isNumber(node.axRole), let n = value as? NSNumber {
      node.data["value"] = n.doubleValue
    }
    if isPressable(node.axRole) {
      node.data["actions"] = ["click"]
    } else if ["AXGroup", "AXImage", "AXCell", "AXUnknown"].contains(node.axRole), !node.name.isEmpty {
      // On web pages and in some apps a group or picture is a button.
      messages += 1
      if actions(node.element).contains(kAXPressAction) { node.data["actions"] = ["click"] }
    } else if node.axRole == "AXRow" {
      node.data["actions"] = ["select"]
    }
    node.data["states"] = states
    if let f = node.frame, f.width > 0, f.height > 0 {
      let o = window?.origin ?? .zero
      node.data["bounds"] = [whole(f.minX - o.x), whole(f.minY - o.y), whole(f.width), whole(f.height)]
    }
  }

  private func childElements(_ node: Node) -> [AXUIElement]? {
    if leafRoles.contains(node.axRole), !node.name.isEmpty { return nil }
    if ["AXTextArea", "AXTextField", "AXStaticText"].contains(node.axRole) { return nil }
    messages += 1
    switch node.axRole {
    case "AXTable", "AXOutline":
      // Only the rows on screen: a long table costs what is visible of it.
      let rows = elements(node.element, kAXVisibleRowsAttribute, limit: 300) ?? elements(node.element, kAXRowsAttribute, limit: 200)
      if let rows, !rows.isEmpty { return rows }
      return elements(node.element, kAXChildrenAttribute, limit: 200)
    case "AXList", "AXGrid":
      if let shown = elements(node.element, kAXVisibleChildrenAttribute, limit: 300), !shown.isEmpty { return shown }
      return elements(node.element, kAXChildrenAttribute, limit: 300)
    case "AXMenuBarItem":
      // A menu's items are read when it is open, not before.
      return (node.data["states"] as? [String])?.contains("selected") == true ? elements(node.element, kAXChildrenAttribute) : nil
    case "AXMenuItem":
      return (node.data["states"] as? [String])?.contains("selected") == true ? elements(node.element, kAXChildrenAttribute) : nil
    default:
      return elements(node.element, kAXChildrenAttribute)
    }
  }

  private func nameFromChildren(_ node: Node) {
    guard node.name.isEmpty, ["AXRow", "AXCell", "AXLink", "AXButton", "AXHeading"].contains(node.axRole) else { return }
    let found = node.texts()
    if !found.isEmpty {
      node.name = found.joined(separator: " · ")
      node.source = .contents
    }
  }

  /// A field without a name takes the text to its left on the same line, or the one just above.
  private func labelFields(_ parent: Node) {
    for field in parent.children where field.name.isEmpty {
      guard isText(field.axRole) || isNumber(field.axRole) || ["AXPopUpButton", "AXCheckBox"].contains(field.axRole), let f = field.frame else { continue }
      var best: (Node, CGFloat)?
      for label in parent.children where label.role == "label" && !label.name.isEmpty {
        guard let l = label.frame else { continue }
        let overlap = min(f.maxY, l.maxY) - max(f.minY, l.minY)
        var distance: CGFloat?
        if overlap > min(f.height, l.height) * 0.5, l.maxX <= f.minX + 4 { distance = f.minX - l.maxX }
        else if l.maxY <= f.minY + 4, f.minY - l.maxY < 24, l.minX < f.maxX, l.maxX > f.minX { distance = 200 + f.minY - l.maxY }
        if let d = distance, d < 400, best == nil || d < best!.1 { best = (label, d) }
      }
      if let (label, _) = best {
        field.name = label.name.hasSuffix(":") ? String(label.name.dropLast()) : label.name
        field.source = .label(label.element)
      }
    }
  }
}

/// One read of an app: its data for Fry, and its elements by path.
final class AppTree {
  let root: JSON
  let truncated: Bool
  let messages: Int
  let at = now()
  private var byPath: [[Int]: Node] = [:]
  private(set) var all: [Node] = []

  init(_ app: RunningApp, maxNodes: Int) throws {
    let reader = TreeReader(budget: maxNodes)
    var windows = app.windows()
    // A panel or a dialog can have the focus without being listed.
    if let focused = isElement(attribute(app.element, kAXFocusedWindowAttribute)), !windows.contains(where: { CFEqual($0, focused) }) { windows.insert(focused, at: 0) }
    let active = app.isFrontmost ? isElement(attribute(app.element, kAXFocusedWindowAttribute)) : nil
    var nodes: [Node] = []
    for (i, w) in windows.enumerated() {
      guard let n = reader.read(w, path: [i], window: nil, depth: 1) else { continue }
      if let active, CFEqual(active, w) { n.data["states"] = (n.data["states"] as? [String] ?? []) + ["active"] }
      nodes.append(n)
    }
    if let bar = isElement(attribute(app.element, kAXMenuBarAttribute)), let n = reader.read(bar, path: [windows.count], window: nil, depth: 1) { nodes.append(n) }
    root = ["path": [Int](), "role": "application", "name": app.name, "children": nodes.map(\.json)]
    truncated = reader.truncated
    messages = reader.messages
    var stack = nodes
    while let n = stack.popLast() {
      byPath[n.path] = n
      all.append(n)
      stack.append(contentsOf: n.children)
    }
  }

  func node(_ path: [Int]) -> Node? { byPath[path] }
}

/// Whether an element is still what Fry saw: its role and name, read again now.
func stillThere(_ node: Node) -> Bool {
  guard let a = try? Attributes(node.element) else { return false }
  guard commonRole(a.string(kAXRoleAttribute), a.string(kAXSubroleAttribute)) == node.role else { return false }
  switch node.source {
  case .own: return directName(a) == node.name
  case .label(let label):
    guard let t = text(attribute(label, kAXValueAttribute)).map(tidy) else { return false }
    return directName(a).isEmpty && (t == node.name || t == node.name + ":")
  case .contents: return TreeReader(budget: 60, seconds: 0.5).read(node.element, path: node.path, window: nil, depth: 1)?.name == node.name
  }
}
