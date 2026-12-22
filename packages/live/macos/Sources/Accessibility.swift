// Reading elements: one message to the app for all of an element's attributes, macOS roles
// turned into the names the Linux helper uses, and names a person would give each control.
import AppKit
import ApplicationServices

let AXTimeout: Float = 1.5

/// The attributes read for every element, in one message.
private let attributeNames: [String] = [
  kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
  kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXExpandedAttribute, "AXDisclosing",
  "AXPlaceholderValue", kAXHelpAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXTitleUIElementAttribute,
  "AXModal", kAXMinimizedAttribute, "AXMenuItemMarkChar", "AXIdentifier",
]
private let attributeIndex: [String: Int] = Dictionary(uniqueKeysWithValues: attributeNames.enumerated().map { ($1, $0) })

struct AXFailure: Error {
  let code: AXError
  /// The element or its app is gone, as opposed to slow or unwilling.
  var gone: Bool { code == .invalidUIElement }
}

func isElement(_ value: AnyObject?) -> AXUIElement? {
  guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return (value as! AXUIElement)
}

/// Without surrounding space and the invisible marks some apps put around numbers.
func tidy(_ s: String) -> String {
  let marks: Set<Unicode.Scalar> = ["\u{200E}", "\u{200F}", "\u{2068}", "\u{2069}", "\u{FEFF}"]
  let kept = s.unicodeScalars.contains(where: marks.contains) ? String(String.UnicodeScalarView(s.unicodeScalars.filter { !marks.contains($0) })) : s
  return kept.trimmingCharacters(in: .whitespacesAndNewlines)
}

/// An element's attributes as read at one moment.
struct Attributes {
  private let values: [AnyObject]

  init(_ element: AXUIElement) throws {
    var out: CFArray?
    let error = AXUIElementCopyMultipleAttributeValues(element, attributeNames as CFArray, AXCopyMultipleAttributeOptions(), &out)
    guard error == .success, let list = out as? [AnyObject], list.count == attributeNames.count else { throw AXFailure(code: error == .success ? .failure : error) }
    values = list
  }

  /// The value, or nil when the element has none (macOS puts an error value in its place).
  subscript(_ name: String) -> AnyObject? {
    let v = values[attributeIndex[name]!]
    if CFGetTypeID(v) == CFNullGetTypeID() { return nil }
    if CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetType(v as! AXValue) == .axError { return nil }
    return v
  }

  func string(_ name: String) -> String { tidy((self[name] as? String) ?? "") }
  func bool(_ name: String) -> Bool? { (self[name] as? NSNumber)?.boolValue }

  var frame: CGRect? {
    guard let p = self[kAXPositionAttribute], let s = self[kAXSizeAttribute], CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &origin), AXValueGetValue(s as! AXValue, .cgSize, &size), origin.x.isFinite, origin.y.isFinite, size.width.isFinite, size.height.isFinite else { return nil }
    return CGRect(origin: origin, size: size)
  }
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var out: AnyObject?
  return AXUIElementCopyAttributeValue(element, name as CFString, &out) == .success ? out : nil
}

func elements(_ element: AXUIElement, _ name: String, limit: Int = 500) -> [AXUIElement]? {
  var out: CFArray?
  let error = AXUIElementCopyAttributeValues(element, name as CFString, 0, limit, &out)
  // An empty list answers noValue or illegalArgument, depending on the app.
  if error == .noValue || error == .illegalArgument { return [] }
  guard error == .success, let list = out as? [AnyObject] else { return nil }
  return list.compactMap(isElement)
}

func settable(_ element: AXUIElement, _ name: String) -> Bool {
  var out: DarwinBoolean = false
  return AXUIElementIsAttributeSettable(element, name as CFString, &out) == .success && out.boolValue
}

@discardableResult
func set(_ element: AXUIElement, _ name: String, _ value: Any) -> AXError {
  AXUIElementSetAttributeValue(element, name as CFString, value as CFTypeRef)
}

func actions(_ element: AXUIElement) -> [String] {
  var out: CFArray?
  return AXUIElementCopyActionNames(element, &out) == .success ? (out as? [String] ?? []) : []
}

func pid(of element: AXUIElement) -> pid_t {
  var out: pid_t = 0
  AXUIElementGetPid(element, &out)
  return out
}

let systemWide: AXUIElement = {
  let e = AXUIElementCreateSystemWide()
  // On the system-wide element this is the limit for every message this process sends.
  AXUIElementSetMessagingTimeout(e, AXTimeout)
  return e
}()

/// The element with the keyboard focus, whatever the app.
func focusedElement() -> AXUIElement? { isElement(attribute(systemWide, kAXFocusedUIElementAttribute)) }

func secureFieldFocused() -> Bool {
  guard let e = focusedElement() else { return false }
  return (attribute(e, kAXSubroleAttribute) as? String) == kAXSecureTextFieldSubrole
}

// ── roles ───────────────────────────────────────────────────────────

/// Parts of a control that say nothing of their own.
let skippedRoles: Set<String> = ["AXScrollBar", "AXSplitter", "AXGrowArea", "AXValueIndicator", "AXColumn", "AXRuler", "AXRulerMarker", "AXMatte", "AXHandle"]
/// Elements whose children only repeat their name.
let leafRoles: Set<String> = ["AXButton", "AXCheckBox", "AXRadioButton", "AXStaticText", "AXImage", "AXSlider", "AXTextField", "AXTextArea", "AXProgressIndicator", "AXLink", "AXHeading", "AXDisclosureTriangle", "AXColorWell", "AXBusyIndicator", "AXLevelIndicator", "AXRelevanceIndicator"]
private let pressableRoles: Set<String> = ["AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXMenuBarItem", "AXLink", "AXDisclosureTriangle", "AXColorWell"]
private let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox"]
private let numberRoles: Set<String> = ["AXSlider", "AXIncrementor", "AXProgressIndicator", "AXLevelIndicator"]

func isText(_ axRole: String) -> Bool { textRoles.contains(axRole) }
func isNumber(_ axRole: String) -> Bool { numberRoles.contains(axRole) }
func isPressable(_ axRole: String) -> Bool { pressableRoles.contains(axRole) }

/// macOS's role in the names the Linux accessibility tree uses, which Fry's rules are written in.
func commonRole(_ role: String, _ subrole: String) -> String {
  switch role {
  case "AXWindow": return subrole == "AXDialog" || subrole == "AXSystemDialog" ? "dialog" : "frame"
  case "AXSheet", "AXDrawer": return "dialog"
  case "AXButton": return "button"
  case "AXPopUpButton", "AXComboBox": return "combo box"
  case "AXMenuButton": return "button"
  case "AXCheckBox": return subrole == "AXSwitch" ? "switch" : subrole == "AXToggle" ? "toggle button" : "check box"
  case "AXRadioButton": return subrole == "AXTabButton" ? "page tab" : "radio button"
  case "AXTextField": return subrole == kAXSecureTextFieldSubrole ? "password text" : subrole == "AXSearchField" ? "entry" : "text"
  case "AXTextArea": return "text"
  case "AXStaticText": return "label"
  case "AXLink": return "link"
  case "AXHeading": return "heading"
  case "AXImage": return "image"
  case "AXTable": return "table"
  case "AXOutline": return "tree"
  case "AXList", "AXGrid": return "list"
  case "AXRow": return subrole == "AXOutlineRow" ? "tree item" : "list item"
  case "AXCell": return "table cell"
  case "AXSlider": return "slider"
  case "AXIncrementor": return "spin button"
  case "AXProgressIndicator", "AXLevelIndicator", "AXBusyIndicator": return "progress bar"
  case "AXMenuBar": return "menu bar"
  case "AXMenuBarItem": return "menu"
  case "AXMenu": return "panel"
  case "AXMenuItem": return "menu item"
  case "AXToolbar": return "tool bar"
  case "AXTabGroup": return "page tab list"
  case "AXDisclosureTriangle": return "toggle button"
  case "AXColorWell": return "button"
  case "AXWebArea": return "document web"
  case "AXScrollArea": return "scroll pane"
  case "AXSplitGroup": return "split pane"
  case "AXApplication": return "application"
  default: return "panel"
  }
}

private let buttonNames: [String: String] = [
  "AXCloseButton": "Close window", "AXMinimizeButton": "Minimize window", "AXZoomButton": "Zoom window", "AXFullScreenButton": "Full screen",
  "AXToolbarButton": "Toolbar", "AXIncrementArrow": "Increase", "AXDecrementArrow": "Decrease", "AXIncrementPage": "Page up", "AXDecrementPage": "Page down",
  "AXSearchField": "Search", "AXSortButton": "Sort",
]

func text(_ value: AnyObject?) -> String? {
  if let s = value as? String { return s }
  if let s = value as? NSAttributedString { return s.string }
  if let d = value as? Date { return ISO8601DateFormatter().string(from: d) }
  if let u = value as? URL { return u.absoluteString }
  return nil
}

/// What an element calls itself, without looking at its neighbours or children.
func directName(_ a: Attributes) -> String {
  let role = a.string(kAXRoleAttribute)
  let title = a.string(kAXTitleAttribute)
  if !title.isEmpty { return title }
  let description = a.string(kAXDescriptionAttribute)
  if role == "AXStaticText" || role == "AXHeading", let value = text(a[kAXValueAttribute]).map(tidy), !value.isEmpty { return value }
  if !description.isEmpty { return description }
  if let label = isElement(a[kAXTitleUIElementAttribute]), let value = text(attribute(label, kAXValueAttribute)) ?? text(attribute(label, kAXTitleAttribute)) {
    let t = tidy(value)
    if !t.isEmpty { return t.hasSuffix(":") ? String(t.dropLast()) : t }
  }
  let placeholder = a.string("AXPlaceholderValue")
  if !placeholder.isEmpty { return placeholder }
  if isPressable(role) || isNumber(role) || isText(role) {
    if let known = buttonNames[a.string(kAXSubroleAttribute)] { return known }
    let help = a.string(kAXHelpAttribute)
    if !help.isEmpty { return help }
    let id = a.string("AXIdentifier")
    return (role == "AXButton" || role == "AXMenuButton") && !id.hasPrefix("_NS:") ? id : ""
  }
  return ""
}
