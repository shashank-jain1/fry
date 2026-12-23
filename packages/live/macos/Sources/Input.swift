// Keys and mouse through CGEvent, and noticing the user's own. Every event Fry makes carries a
// mark, so anything without it is a person (or another program) at the controls.
import AppKit
import Carbon.HIToolbox

private let MARK: Int64 = 0x4652_594C  // "FRYL"

private let named: [String: Int] = [
  "return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "space": kVK_Space, "escape": kVK_Escape, "esc": kVK_Escape,
  // The key a Mac calls Delete is the one that deletes backwards.
  "delete": kVK_Delete, "backspace": kVK_Delete, "forwarddelete": kVK_ForwardDelete, "forward_delete": kVK_ForwardDelete, "del": kVK_ForwardDelete,
  "left": kVK_LeftArrow, "right": kVK_RightArrow, "up": kVK_UpArrow, "down": kVK_DownArrow,
  "home": kVK_Home, "end": kVK_End, "page_up": kVK_PageUp, "pageup": kVK_PageUp, "prior": kVK_PageUp, "page_down": kVK_PageDown, "pagedown": kVK_PageDown, "next": kVK_PageDown,
  "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3, "f4": kVK_F4, "f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9, "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12,
]
private let symbols: [String: String] = ["plus": "+", "minus": "-", "equal": "=", "comma": ",", "period": ".", "slash": "/", "backslash": "\\", "semicolon": ";", "apostrophe": "'", "grave": "`", "bracketleft": "[", "bracketright": "]"]
private let modifiers: [String: CGEventFlags] = [
  "cmd": .maskCommand, "command": .maskCommand, "super": .maskCommand, "meta": .maskCommand, "win": .maskCommand,
  "ctrl": .maskControl, "control": .maskControl, "alt": .maskAlternate, "option": .maskAlternate, "opt": .maskAlternate, "shift": .maskShift, "fn": .maskSecondaryFn,
]

struct Combo {
  let key: CGKeyCode
  let flags: CGEventFlags
}

/// Where each character is on the user's keyboard, for shortcuts.
private func layoutKey(for character: String, command: Bool) -> (CGKeyCode, Bool)? {
  // The input source functions belong to the main thread.
  onMain { () -> (CGKeyCode, Bool)? in
    // With a layout that has no Latin letters, shortcuts follow the last one that has.
    for source in [TISCopyCurrentKeyboardLayoutInputSource(), TISCopyCurrentASCIICapableKeyboardLayoutInputSource()] {
      guard let source = source?.takeRetainedValue(), let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { continue }
      let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
      let found: (CGKeyCode, Bool)? = data.withUnsafeBytes { bytes in
        guard let layout = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return nil }
        for shift in [false, true] {
          for code in 0..<UInt16(128) {
            var state: UInt32 = 0
            var length = 0
            var chars = [UniChar](repeating: 0, count: 4)
            let mods = UInt32(((command ? cmdKey : 0) | (shift ? shiftKey : 0)) >> 8) & 0xFF
            let status = UCKeyTranslate(layout, code, UInt16(kUCKeyActionDown), mods, UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysMask), &state, 4, &length, &chars)
            if status == noErr, length > 0, String(utf16CodeUnits: chars, count: length) == character { return (code, shift) }
          }
        }
        return nil
      }
      if let found { return found }
    }
    return nil
  }
}

func parseCombo(_ text: String) throws -> Combo {
  var parts = text.replacingOccurrences(of: " ", with: "").components(separatedBy: "+")
  // "cmd++" is the plus key.
  if parts.count >= 2, parts.suffix(2) == ["", ""] { parts = parts.dropLast(2) + ["plus"] }
  guard let last = parts.last, !last.isEmpty else { throw Fail("\"\(text)\" is not a key combination.") }
  var flags: CGEventFlags = []
  for p in parts.dropLast() {
    guard let m = modifiers[p.lowercased()] else { throw Fail("\"\(p)\" is not a modifier Fry knows. Use cmd, ctrl, option, shift or fn.") }
    flags.insert(m)
  }
  let low = last.lowercased()
  if let code = named[low] {
    if [kVK_LeftArrow, kVK_RightArrow, kVK_UpArrow, kVK_DownArrow].contains(code) { flags.insert([.maskNumericPad, .maskSecondaryFn]) }
    if [kVK_Home, kVK_End, kVK_PageUp, kVK_PageDown, kVK_ForwardDelete].contains(code) { flags.insert(.maskSecondaryFn) }
    return Combo(key: CGKeyCode(code), flags: flags)
  }
  let character = symbols[low] ?? (last.count == 1 ? (flags.isEmpty ? last : low) : "")
  guard !character.isEmpty else { throw Fail("\"\(last)\" is not a key Fry knows.") }
  guard let (code, shift) = layoutKey(for: character, command: flags.contains(.maskCommand)) ?? layoutKey(for: character, command: false) else { throw Fail("\"\(last)\" is not on this keyboard layout.") }
  if shift { flags.insert(.maskShift) }
  return Combo(key: code, flags: flags)
}

/// Where the last frame's screen is, so positions in the image land on it.
var frameOrigin = CGPoint.zero

final class Input {
  // Private state: keys the user holds do not mix into Fry's.
  private let source = CGEventSource(stateID: .privateState)

  private func post(_ event: CGEvent?) throws {
    guard let event else { throw Fail("macOS did not make the input event.") }
    event.setIntegerValueField(.eventSourceUserData, value: MARK)
    event.post(tap: .cghidEventTap)
  }

  /// The app must be in front before anything is typed: keys go to whatever is.
  private func front(_ name: String?) throws -> RunningApp? {
    guard let name else { return nil }
    let app = try findApp(name)
    activity.begin(app.pid)
    guard bringForward(app) else { throw Fail("\(app.name) could not be brought to the front, so nothing was typed.") }
    return app
  }

  private func stillFront(_ app: RunningApp?) throws {
    if let app, !app.isFrontmost { throw Fail("Another app came to the front while typing, so Fry stopped.") }
  }

  func keys(_ p: JSON) throws -> JSON {
    let app = try front(p.string("app"))
    if let text = p.string("text") {
      if secureFieldFocused() { throw Fail("The cursor is in a password field: Fry does not type passwords. Ask the user to type it.") }
      try type(text, app)
      return ["ok": true]
    }
    guard let text = p.string("combo") else { throw Fail("Name the keys to press.") }
    let combo = try parseCombo(text)
    for i in 0..<max(1, min(50, p.int("repeat") ?? 1)) {
      if i > 0 { pause(0.03) }
      try tap(combo)
    }
    return ["ok": true]
  }

  private func tap(_ combo: Combo) throws {
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: source, virtualKey: combo.key, keyDown: down)
      e?.flags = combo.flags
      try post(e)
      if down { pause(0.008) }
    }
  }

  func type(_ text: String, _ app: RunningApp?) throws {
    var chunk: [UniChar] = []
    func flush() throws {
      guard !chunk.isEmpty else { return }
      try stillFront(app)
      for down in [true, false] {
        let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
        e?.flags = []
        e?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        try post(e)
      }
      chunk = []
      pause(0.006)
    }
    for ch in text {
      if ch == "\n" || ch == "\r\n" || ch == "\t" {
        try flush()
        try stillFront(app)
        try tap(Combo(key: CGKeyCode(ch == "\t" ? kVK_Tab : kVK_Return), flags: []))
        pause(0.01)
        continue
      }
      let units = Array(String(ch).utf16)
      // One event carries at most 20 units; a character is never split.
      if chunk.count + units.count > 20 { try flush() }
      chunk += units
    }
    try flush()
  }

  // ── mouse ─────────────────────────────────────────────────────────

  func click(at point: CGPoint, button: String = "left", double: Bool = false) throws {
    let (kind, down, up): (CGMouseButton, CGEventType, CGEventType) = button == "right" ? (.right, .rightMouseDown, .rightMouseUp) : button == "middle" ? (.center, .otherMouseDown, .otherMouseUp) : (.left, .leftMouseDown, .leftMouseUp)
    try post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: kind))
    pause(0.03)
    for i in 1...(double ? 2 : 1) {
      for type in [down, up] {
        let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: kind)
        e?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        e?.flags = []
        try post(e)
        pause(0.03)
      }
    }
  }

  /// Hold the button and move in steps: a drag begins only after some way.
  func drag(from start: CGPoint, to end: CGPoint) throws {
    func send(_ type: CGEventType, _ at: CGPoint) throws {
      let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: at, mouseButton: .left)
      e?.flags = []
      try post(e)
    }
    try send(.mouseMoved, start)
    pause(0.05)
    try send(.leftMouseDown, start)
    var held = true
    // Whatever happens, the button is let go.
    defer { if held { try? send(.leftMouseUp, end) } }
    pause(0.12)
    let steps = max(12, min(40, Int(max(abs(end.x - start.x), abs(end.y - start.y)) / 15)))
    for i in 1...steps {
      let k = CGFloat(i) / CGFloat(steps)
      try send(.leftMouseDragged, CGPoint(x: start.x + (end.x - start.x) * k, y: start.y + (end.y - start.y) * k))
      pause(0.012)
    }
    pause(0.2)
    try send(.leftMouseDragged, end)
    pause(0.05)
    try send(.leftMouseUp, end)
    held = false
  }

  /// A click or scroll at a place in the last frame.
  func pointer(_ p: JSON) throws -> JSON {
    guard let x = p.double("x"), let y = p.double("y") else { throw Fail("Name the place to click.") }
    // Elements say where they are on the screen; places in a picture count from its corner.
    let origin = p.bool("onScreen") == true ? CGPoint.zero : CGPoint(x: frameOrigin.x, y: frameOrigin.y)
    let point = CGPoint(x: x + origin.x, y: y + origin.y)
    let app = try front(p.string("app"))
    if let app {
      guard let hit = elementAt(point, app) else { throw Fail("macOS could not say what is at that point, so Fry did not click.") }
      let owner = pid(of: hit)
      if owner != app.pid { throw Fail("\(NSRunningApplication(processIdentifier: owner)?.localizedName ?? "Another app") is at that point, not \(app.name), so Fry did not click.") }
    }
    if let button = p.string("button") { try click(at: point, button: button, double: p.bool("double") ?? false) }
    if p.bool("drag") == true, let toX = p.double("toX"), let toY = p.double("toY") {
      let end = CGPoint(x: toX + origin.x, y: toY + origin.y)
      if let app {
        guard let hit = elementAt(end, app), pid(of: hit) == app.pid else { throw Fail("\(app.name) is not what is at the place to drop it, so Fry did not drag.") }
      }
      try drag(from: point, to: end)
    } else if p.bool("hover") == true {
      try post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
    }
    if let lines = p.int("scroll"), lines != 0 {
      try post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
      let e = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 1, wheel1: Int32(clamping: -lines), wheel2: 0, wheel3: 0)
      try post(e)
    }
    return ["ok": true]
  }
}

/// What a click at this point would reach. Fry's own marks let clicks through, so they are
/// looked past.
func elementAt(_ point: CGPoint, _ app: RunningApp) -> AXUIElement? {
  if onMain({ overlay.interactive(at: point) }) { return nil }
  var out: AXUIElement?
  if AXUIElementCopyElementAtPosition(systemWide, Float(point.x), Float(point.y), &out) == .success, let e = out, pid(of: e) != ownPid { return e }
  out = nil
  return AXUIElementCopyElementAtPosition(app.element, Float(point.x), Float(point.y), &out) == .success ? out : nil
}

// ── the user taking over ────────────────────────────────────────────

final class Takeover {
  private var tap: CFMachPort?
  private var watching = true
  private var lastSent = 0.0
  private var moved: CGFloat = 0
  private var movedAt = 0.0
  /// The user shows Fry how something is done: say what they press.
  private var showing = false
  private let shownQueue = DispatchQueue(label: "shown")
  private let lock = NSLock()

  var available: Bool { tap != nil }

  func watch(_ on: Bool) {
    lock.lock()
    watching = on
    lastSent = 0
    moved = 0
    lock.unlock()
  }

  func record(_ on: Bool) {
    lock.lock()
    showing = on
    lock.unlock()
  }

  /// Listen to input from now on. It only listens: nothing is held up or changed.
  @discardableResult
  func start() -> Bool {
    if tap != nil { return true }
    let kinds: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged, .scrollWheel, .keyDown]
    let mask = kinds.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << CGEventMask($1.rawValue)) }
    let callback: CGEventTapCallBack = { _, type, event, _ in
      takeover.saw(type, event)
      return Unmanaged.passUnretained(event)
    }
    guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: callback, userInfo: nil) else { return false }
    tap = port
    let thread = Thread {
      CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil, port, 0), .commonModes)
      CGEvent.tapEnable(tap: port, enable: true)
      CFRunLoopRun()
    }
    thread.name = "takeover"
    thread.start()
    return true
  }

  fileprivate func saw(_ type: CGEventType, _ event: CGEvent) {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
      return
    }
    if event.getIntegerValueField(.eventSourceUserData) == MARK { return }
    lock.lock()
    defer { lock.unlock() }
    if showing {
      show(type, event)
      return
    }
    guard watching else { return }
    let t = now()
    if type == .mouseMoved {
      // A nudged desk is not taking over: the pointer has to travel.
      if t - movedAt > 0.4 { moved = 0 }
      movedAt = t
      moved += hypot(CGFloat(event.getDoubleValueField(.mouseEventDeltaX)), CGFloat(event.getDoubleValueField(.mouseEventDeltaY)))
      if moved < 6 { return }
    }
    if t - lastSent < 0.2 { return }
    lastSent = t
    send(["event": "user-input", "idleMs": 0])
  }

  private func show(_ type: CGEventType, _ event: CGEvent) {
    switch type {
    case .leftMouseDown, .rightMouseDown, .otherMouseDown:
      let at = event.location
      let button = type == .leftMouseDown ? "left" : type == .rightMouseDown ? "right" : "middle"
      shownQueue.async { pressed(at, button) }
    case .keyDown:
      // What is typed is never looked at: only shortcuts, and the few keys that do something.
      guard event.getIntegerValueField(.keyboardEventAutorepeat) == 0, let combo = shortcut(event) else { return }
      shownQueue.async { send(["event": "user-key", "keys": combo]) }
    default: return
    }
  }
}

/// A key event as a combination, when it is one that does something rather than writes.
private func shortcut(_ event: CGEvent) -> String? {
  let keys: [Int: String] = [kVK_Return: "return", kVK_ANSI_KeypadEnter: "return", kVK_Escape: "escape", kVK_ForwardDelete: "forwarddelete", kVK_F1: "f1", kVK_F2: "f2", kVK_F3: "f3", kVK_F4: "f4", kVK_F5: "f5", kVK_F6: "f6", kVK_F7: "f7", kVK_F8: "f8", kVK_F9: "f9", kVK_F10: "f10", kVK_F11: "f11", kVK_F12: "f12"]
  let withModifier: [Int: String] = [kVK_LeftArrow: "left", kVK_RightArrow: "right", kVK_UpArrow: "up", kVK_DownArrow: "down", kVK_Delete: "delete", kVK_Space: "space", kVK_Home: "home", kVK_End: "end", kVK_Tab: "tab"]
  let code = Int(event.getIntegerValueField(.keyboardEventKeycode))
  let command = event.flags.contains(.maskCommand), control = event.flags.contains(.maskControl)
  var key = keys[code]
  if key == nil, command || control {
    key = withModifier[code]
    if key == nil, let typed = NSEvent(cgEvent: event)?.charactersIgnoringModifiers?.lowercased(), typed.count == 1, let c = typed.unicodeScalars.first, c.value > 32, c.value < 127 { key = typed == "+" ? "plus" : typed }
  }
  // Going to another app is seen by where the next step is.
  guard let key, !(command && key == "tab") else { return nil }
  let held = [(control, "ctrl"), (event.flags.contains(.maskAlternate), "option"), (event.flags.contains(.maskShift), "shift"), (command, "cmd")].filter { $0.0 }.map { $0.1 }
  return (held + [key]).joined(separator: "+")
}

/// Say what the user pressed: the element at that place, and what it is in.
private func pressed(_ point: CGPoint, _ button: String) {
  if onMain({ overlay.interactive(at: point) }) { return }
  var out: AXUIElement?
  guard AXUIElementCopyElementAtPosition(systemWide, Float(point.x), Float(point.y), &out) == .success, let hit = out else { return }
  let owner = pid(of: hit)
  if owner == ownPid { return }
  var chain: [JSON] = []
  var window = ""
  var next: AXUIElement? = hit
  for _ in 0..<24 {
    guard let element = next, let a = try? Attributes(element) else { break }
    let node = Node(element, [], a)
    if node.axRole == "AXApplication" { break }
    if node.axRole == "AXWindow" {
      window = node.name
      break
    }
    let password = node.role == "password text"
    var one: JSON = ["role": node.role, "name": password ? "" : node.name]
    if password { one["password"] = true }
    chain.append(one)
    next = isElement(attribute(element, kAXParentAttribute))
  }
  let name = NSRunningApplication(processIdentifier: owner)?.localizedName ?? ""
  send(["event": "user-click", "app": name, "window": window, "button": button, "x": Double(point.x), "y": Double(point.y), "chain": chain])
}

let takeover = Takeover()
let input = Input()
