// Acting on one element: found again and checked first, and the result read back after.
import AppKit
import ApplicationServices

private let GONE = "That element is no longer there. Look again."
/// How long a press may take to answer. One that opens a dialog or a menu answers when it closes.
private let PRESS_SECONDS = 0.25

final class Hands {
  private var trees: [pid_t: AppTree] = [:]

  func tree(_ app: RunningApp, maxNodes: Int) throws -> AppTree {
    activity.observe(app)
    waking.wake(app)
    let t = try AppTree(app, maxNodes: maxNodes)
    trees[app.pid] = t
    return t
  }

  /// The element Fry saw at this path, checked now. When the app has rebuilt its window, the
  /// same place in a new read, or the only element like it.
  func resolve(_ p: JSON) throws -> (RunningApp, Node) {
    let app = try findApp(p.string("app") ?? "")
    let path = (p["path"] as? [NSNumber] ?? []).map(\.intValue)
    let role = p.string("role")
    let name = p.string("name")
    func matches(_ n: Node) -> Bool { (role == nil || n.role == role) && (name == nil || n.name == name) }
    if let n = trees[app.pid]?.node(path), matches(n), stillThere(n) { return (app, n) }
    let fresh = try tree(app, maxNodes: MAX_NODES)
    if let n = fresh.node(path), matches(n) { return (app, n) }
    let like = fresh.all.filter(matches)
    guard role != nil, let name, !name.isEmpty, like.count == 1 else { throw Fail(GONE) }
    return (app, like[0])
  }

  func act(_ p: JSON) throws -> JSON {
    let (app, node) = try resolve(p)
    let action = p.string("action") ?? ""
    if node.role == "password text", ["set", "type", "read"].contains(action) {
      throw Fail("That is a password field: Fry does not read or type passwords. Ask the user to type it.")
    }
    if ["click", "set", "toggle", "select"].contains(action), (attribute(node.element, kAXEnabledAttribute) as? NSNumber)?.boolValue == false {
      throw Fail("That element is disabled.")
    }
    activity.begin(app.pid)
    switch action {
    case "click": return ["ok": true, "via": try press(app, node)]
    case "set": return try setValue(app, node, p.string("text") ?? "")
    case "focus": return try focus(app, node)
    case "toggle": return try toggle(app, node, p.bool("on"))
    case "select": return try select(app, node)
    case "scroll": return try scroll(app, node)
    case "read": return read(node)
    default: throw Fail("Unknown action \(action).")
    }
  }

  // ── pressing ──────────────────────────────────────────────────────

  private final class Answer { var error: AXError? }

  private func perform(_ element: AXUIElement, _ action: String) -> AXError? {
    let answer = Answer()
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.global(qos: .userInitiated).async {
      let e = AXUIElementPerformAction(element, action as CFString)
      answer.error = e
      done.signal()
    }
    return done.wait(timeout: .now() + PRESS_SECONDS) == .success ? answer.error : nil
  }

  private func press(_ app: RunningApp, _ node: Node) throws -> String {
    let offered = actions(node.element)
    if let action = [kAXPressAction, kAXPickAction].first(where: offered.contains) {
      let started = now()
      defer {
        // A menu blinks and closes before it does what was chosen.
        if node.axRole == "AXMenuItem" { until(0.7) { activity.menuClosed(app.pid) > started } }
      }
      // No answer yet: it was delivered, and opened something that is still open.
      guard let error = perform(node.element, action) else { return "click" }
      switch error {
      case .success, .cannotComplete: return "click"
      case .invalidUIElement: throw Fail(GONE)
      case .actionUnsupported, .notImplemented: break
      // Pressing again could do it twice, so Fry does not.
      default: throw Fail("\(app.name) reported a problem with that press. It may still have worked: look before trying again.")
      }
    }
    if node.axRole == "AXRow" { return try select(app, node).string("via") ?? "select" }
    try clickInPlace(app, node)
    return "mouse"
  }

  /// The last resort: a mouse click, only when macOS says the element is what is at that point.
  private func clickInPlace(_ app: RunningApp, _ node: Node, double: Bool = false) throws {
    guard bringForward(app, window: window(of: node.element)) else { throw Fail("\(app.name) could not be brought to the front, so Fry did not click.") }
    AXUIElementPerformAction(node.element, "AXScrollToVisible" as CFString)
    guard let f = (try? Attributes(node.element))?.frame, f.width > 0, f.height > 0 else { throw Fail("That element is not on the screen.") }
    let point = CGPoint(x: f.midX, y: f.midY)
    // The window may still be coming forward.
    var covered = "Something else"
    let clear = until(0.4, every: 0.03) {
      guard let hit = elementAt(point, app) else { return false }
      let owner = pid(of: hit)
      if owner != app.pid {
        covered = NSRunningApplication(processIdentifier: owner)?.localizedName ?? "Another app"
        return false
      }
      covered = "Another part of \(app.name)"
      return CFEqual(hit, node.element) || within(hit, node.element, 12) || within(node.element, hit, 4)
    }
    guard clear else { throw Fail("\(covered) is where that element should be, so Fry did not click. Look again.") }
    try input.click(at: point, double: double)
  }

  private func within(_ inner: AXUIElement, _ outer: AXUIElement, _ levels: Int) -> Bool {
    var e = inner
    for _ in 0..<levels {
      guard let parent = isElement(attribute(e, kAXParentAttribute)) else { return false }
      if CFEqual(parent, outer) { return true }
      e = parent
    }
    return false
  }

  func window(of element: AXUIElement) -> AXUIElement? {
    if (attribute(element, kAXRoleAttribute) as? String) == "AXWindow" { return element }
    return isElement(attribute(element, kAXWindowAttribute))
  }

  // ── text and numbers ──────────────────────────────────────────────

  private func value(_ element: AXUIElement) -> String? { text(attribute(element, kAXValueAttribute)) }

  private func letters(_ s: String) -> String { String(s.unicodeScalars.filter(CharacterSet.alphanumerics.contains)).lowercased() }

  private func setValue(_ app: RunningApp, _ node: Node, _ wanted: String) throws -> JSON {
    let e = node.element
    if isNumber(node.axRole) {
      guard let n = Double(wanted.trimmingCharacters(in: .whitespaces)) else { throw Fail("That element takes a number.") }
      guard settable(e, kAXValueAttribute), set(e, kAXValueAttribute, NSNumber(value: n)) == .success else { throw Fail("That element does not take a value.") }
      until(0.3) { abs(((attribute(e, kAXValueAttribute) as? NSNumber)?.doubleValue ?? .infinity) - n) < 0.001 }
      let got = (attribute(e, kAXValueAttribute) as? NSNumber)?.doubleValue
      return ["ok": true, "value": got ?? n]
    }
    if node.axRole == "AXPopUpButton" { throw Fail("That is a pop-up menu: click it, then click the choice.") }
    guard isText(node.axRole) else { throw Fail("That element does not take text.") }
    guard settable(e, kAXValueAttribute) || settable(e, kAXSelectedTextAttribute) else { throw Fail("That text cannot be changed.") }
    let before = value(e) ?? ""
    // Apps differ in line endings only.
    func took() -> Bool {
      guard let v = value(e) else { return wanted.isEmpty }
      return v == wanted || v.replacingOccurrences(of: "\r\n", with: "\n") == wanted
    }
    /// The app took the text and wrote it its own way (a phone number, a date).
    func formatted() -> String? {
      guard let v = value(e), v != before, !letters(wanted).isEmpty, letters(v) == letters(wanted) else { return nil }
      return v
    }
    func done(_ via: String) -> JSON? {
      if until(0.15, { took() }) { return ["ok": true, "via": via] }
      if let v = formatted() { return ["ok": true, "via": via, "text": v] }
      return nil
    }
    /// The value itself. A web page hears about it; a Mac app's own field shows the text and may
    /// never tell the app, so there it comes last.
    func byValue() -> JSON? {
      settable(e, kAXValueAttribute) && set(e, kAXValueAttribute, wanted) == .success ? done("value") : nil
    }
    /// As typing does: replace everything through the cursor, so the app reacts to it.
    func byCursor() -> JSON? {
      guard settable(e, kAXSelectedTextAttribute) else { return nil }
      set(e, kAXFocusedAttribute, true)
      guard until(0.2, { (attribute(e, kAXFocusedAttribute) as? NSNumber)?.boolValue == true }) else { return nil }
      var all = CFRange(location: 0, length: (attribute(e, kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue ?? before.utf16.count)
      guard let range = AXValueCreate(.cfRange, &all), before.isEmpty || set(e, kAXSelectedTextRangeAttribute, range) == .success, set(e, kAXSelectedTextAttribute, wanted) == .success else { return nil }
      return done("cursor")
    }
    let web = inWebPage(e)
    // Safari writes at the page's own cursor, whichever field was asked for. So the page's focus
    // must be seen to be in this field before anything is written.
    var other: (element: AXUIElement, was: String?)?
    if web, !hasFocus(app, e) {
      if let f = isElement(attribute(app.element, kAXFocusedUIElementAttribute)), let role = attribute(f, kAXRoleAttribute) as? String, isText(role) { other = (f, value(f)) }
      set(e, kAXFocusedAttribute, true)
      if !until(0.3, { hasFocus(app, e) }) {
        try clickInPlace(app, node)
        guard until(0.4, { hasFocus(app, e) }) else { throw Fail("That field did not take the keyboard focus, so nothing was written.") }
      }
    }
    if web, let r = byValue() { return r }
    if let r = byCursor() { return r }
    if let other, value(other.element) != other.was { throw Fail("The page put the text in another field. Look again and correct it.") }
    // A field takes the cursor only in the front window of some apps.
    let front = bringForward(app, window: window(of: e))
    if front, let r = byCursor() { return r }
    // Real keys. Not with line breaks: in a chat box Return sends.
    if front, !wanted.contains("\n") {
      set(e, kAXFocusedAttribute, true)
      let focused = until(0.3) { focusedElement().map { CFEqual($0, e) || within($0, e, 4) } ?? false }
      if focused, !secureFieldFocused() {
        _ = try input.keys(["combo": "cmd+a"])
        if wanted.isEmpty { _ = try input.keys(["combo": "backspace"]) } else { try input.type(wanted, app) }
        until(0.6, every: 0.02) { took() }
        if let r = done("keys") { return r }
      }
    }
    if !web, let r = byValue() { return r }
    if let v = value(e), v != before { return ["ok": true, "text": v] }
    throw Fail("\(app.name) did not take the text.")
  }

  /// Whether the app itself says the keyboard is in this element. The element's own answer can run
  /// ahead of a web page.
  private func hasFocus(_ app: RunningApp, _ e: AXUIElement) -> Bool {
    guard let f = isElement(attribute(app.element, kAXFocusedUIElementAttribute)) else { return false }
    return CFEqual(f, e) || within(f, e, 4)
  }

  private func inWebPage(_ element: AXUIElement) -> Bool {
    var e = element
    for _ in 0..<60 {
      guard let parent = isElement(attribute(e, kAXParentAttribute)), let role = attribute(parent, kAXRoleAttribute) as? String else { return false }
      if role == "AXWebArea" { return true }
      if role == "AXWindow" || role == "AXApplication" { return false }
      e = parent
    }
    return false
  }

  private func read(_ node: Node) -> JSON {
    let e = node.element
    var out: JSON = ["ok": true, "name": node.name]
    let count = (attribute(e, kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue ?? 0
    if count > 20000 {
      var range = CFRange(location: 0, length: 20000)
      var result: AnyObject?
      if let r = AXValueCreate(.cfRange, &range), AXUIElementCopyParameterizedAttributeValue(e, kAXStringForRangeParameterizedAttribute as CFString, r, &result) == .success, let s = text(result) { out["text"] = s }
    }
    if out["text"] == nil {
      let v = attribute(e, kAXValueAttribute)
      if let s = text(v) { out["text"] = String(s.prefix(20000)) }
      else if isNumber(node.axRole), let n = v as? NSNumber { out["value"] = n.doubleValue }
    }
    if out["text"] == nil {
      // A page, a row or a group: the text inside it, in order.
      let inside = TreeReader(budget: 800, seconds: 1.5).read(e, path: node.path, window: nil, depth: 1)
      out["text"] = String((inside?.texts(400) ?? []).joined(separator: "\n").prefix(20000))
    }
    return out
  }

  // ── focus, switches, choices, scrolling ───────────────────────────

  private func focus(_ app: RunningApp, _ node: Node) throws -> JSON {
    if node.axRole == "AXWindow" { return ["ok": bringForward(app, window: node.element)] }
    let e = node.element
    let web = inWebPage(e)
    let isFocused = { (attribute(e, kAXFocusedAttribute) as? NSNumber)?.boolValue == true && (!web || self.hasFocus(app, e)) }
    if isFocused() { return ["ok": true] }
    _ = bringForward(app, window: window(of: e))
    set(e, kAXFocusedAttribute, true)
    if until(0.3, isFocused) { return ["ok": true] }
    guard isText(node.axRole) else { throw Fail("That element does not take the keyboard focus.") }
    try clickInPlace(app, node)
    guard until(0.4, isFocused) else { throw Fail("That field did not take the keyboard focus.") }
    return ["ok": true, "via": "mouse"]
  }

  private func isOn(_ e: AXUIElement) -> Bool? {
    guard let a = try? Attributes(e) else { return nil }
    if let v = a[kAXValueAttribute] as? NSNumber { return v.intValue == 1 }
    return a.bool(kAXExpandedAttribute) ?? a.bool(kAXSelectedAttribute)
  }

  private func toggle(_ app: RunningApp, _ node: Node, _ want: Bool?) throws -> JSON {
    let before = isOn(node.element)
    if let want, want == before { return ["ok": true, "changed": false] }
    if let want, node.axRole == "AXRadioButton", !want { throw Fail("A radio button is turned off by choosing another one.") }
    let via = try press(app, node)
    // Some apps replace the element as it changes; then the next look tells.
    guard let before else { return ["ok": true, "changed": true, "via": via] }
    let changed = until(1.0, every: 0.02) {
      guard let v = isOn(node.element) else { return true }
      return v != before
    }
    guard changed else { throw Fail("It was pressed, but it did not change.") }
    return ["ok": true, "changed": true, "via": via]
  }

  private func select(_ app: RunningApp, _ node: Node) throws -> JSON {
    if ["AXRadioButton", "AXMenuItem", "AXMenuBarItem", "AXButton", "AXCheckBox", "AXLink"].contains(node.axRole) { return ["ok": true, "via": try press(app, node)] }
    // The text in a row stands for its row.
    var target = node.element
    var role = node.axRole
    for _ in 0..<5 where role != "AXRow" {
      if role != "AXStaticText", role != "AXTextField", settable(target, kAXSelectedAttribute) { break }
      guard let parent = isElement(attribute(target, kAXParentAttribute)), let r = attribute(parent, kAXRoleAttribute) as? String, r != "AXWindow" else { break }
      target = parent
      role = r
    }
    let selected = { (attribute(target, kAXSelectedAttribute) as? NSNumber)?.boolValue == true }
    let parent = isElement(attribute(target, kAXParentAttribute))
    if let parent, ["AXTable", "AXOutline"].contains((attribute(parent, kAXRoleAttribute) as? String) ?? ""), set(parent, kAXSelectedRowsAttribute, [target]) == .success, until(0.25, selected) { return ["ok": true, "via": "selection"] }
    if set(target, kAXSelectedAttribute, true) == .success, until(0.25, selected) { return ["ok": true, "via": "selection"] }
    if let parent, set(parent, kAXSelectedChildrenAttribute, [target]) == .success, until(0.25, selected) { return ["ok": true, "via": "selection"] }
    try clickInPlace(app, node)
    return ["ok": true, "via": "mouse"]
  }

  /// Bring an element into view; a list, table or page is moved on by one screenful.
  private func scroll(_ app: RunningApp, _ node: Node) throws -> JSON {
    let moves: Set<String> = ["AXTable", "AXOutline", "AXList", "AXGrid", "AXScrollArea", "AXWebArea", "AXTextArea"]
    if !moves.contains(node.axRole), actions(node.element).contains("AXScrollToVisible"), perform(node.element, "AXScrollToVisible") ?? .success == .success { return ["ok": true] }
    var area: AXUIElement? = node.element
    for _ in 0..<15 {
      guard let e = area, (attribute(e, kAXRoleAttribute) as? String) != "AXScrollArea" else { break }
      area = isElement(attribute(e, kAXParentAttribute))
    }
    guard let area, (attribute(area, kAXRoleAttribute) as? String) == "AXScrollArea", let view = (try? Attributes(area))?.frame else { throw Fail("There is nothing to scroll there.") }
    guard let bar = isElement(attribute(area, kAXVerticalScrollBarAttribute)), let at = (attribute(bar, kAXValueAttribute) as? NSNumber)?.doubleValue else { return ["ok": true, "changed": false] }
    // The content is the scroll area's child that is taller than it.
    let content = (elements(area, kAXChildrenAttribute, limit: 20) ?? []).compactMap { (try? Attributes($0))?.frame }.max { $0.height < $1.height }
    guard let content, content.height > view.height else { return ["ok": true, "changed": false] }
    let hidden = content.height - view.height
    var to = at
    if moves.contains(node.axRole) { to = at + Double(view.height * 0.9 / hidden) }
    else if let f = (try? Attributes(node.element))?.frame, f.minY < view.minY || f.maxY > view.maxY { to = Double((f.midY - content.minY - view.height / 2) / hidden) }
    to = max(0, min(1, to))
    guard abs(to - at) > 0.0001 else { return ["ok": true, "changed": false] }
    guard set(bar, kAXValueAttribute, NSNumber(value: to)) == .success else { throw Fail("\(app.name) did not scroll.") }
    // The move is animated: done when the bar has stopped.
    var last = at
    var still = 0
    until(1.0, every: 0.02) {
      let v = (attribute(bar, kAXValueAttribute) as? NSNumber)?.doubleValue ?? to
      still = abs(v - last) < 1e-7 && v != at ? still + 1 : 0
      last = v
      return still >= 3
    }
    return ["ok": true, "changed": true]
  }

  /// Where an element is: in its window, and on the screen for the overlay's marks.
  func bounds(_ p: JSON) throws -> JSON {
    let (_, node) = try resolve(p)
    guard let f = (try? Attributes(node.element))?.frame else { return ["bounds": NSNull()] }
    var out: JSON = ["screen": rect(f)]
    var origin = CGPoint.zero
    if let w = window(of: node.element), let wf = (try? Attributes(w))?.frame {
      origin = wf.origin
      out["window"] = [whole(wf.width), whole(wf.height)]
      out["windowScreen"] = rect(wf)
    }
    out["bounds"] = rect(f.offsetBy(dx: -origin.x, dy: -origin.y))
    return out
  }
}

let hands = Hands()
