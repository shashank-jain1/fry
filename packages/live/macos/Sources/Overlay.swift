// What the GNOME extension does on Linux (Phase 8 §14.2): marks on the screen, the status in the
// menu bar, approvals, and hotkeys. Everything here runs on the main thread.
import AppKit
import Carbon.HIToolbox

private let accent = NSColor(srgbRed: 1, green: 0.42, blue: 0.17, alpha: 1)

/// Screen positions from the top left, as accessibility gives them, in AppKit's from the bottom.
private func flipped(_ r: CGRect) -> CGRect {
  let height = NSScreen.screens.first?.frame.height ?? 0
  return CGRect(x: r.minX, y: height - r.maxY, width: r.width, height: r.height)
}

private struct Mark {
  let kind: String
  let rect: CGRect
  let text: String
}

private final class MarksView: NSView {
  var marks: [Mark] = [] { didSet { needsDisplay = true } }

  override func draw(_ dirty: NSRect) {
    guard let window else { return }
    for m in marks {
      let r = flipped(m.rect).offsetBy(dx: -window.frame.minX, dy: -window.frame.minY)
      accent.setStroke()
      switch m.kind {
      case "outline":
        let path = NSBezierPath(roundedRect: r.insetBy(dx: -2, dy: -2), xRadius: 11, yRadius: 11)
        path.lineWidth = 2
        accent.withAlphaComponent(0.55).setStroke()
        path.stroke()
      case "ring":
        let path = NSBezierPath(ovalIn: CGRect(x: r.midX - 16, y: r.midY - 16, width: 32, height: 32))
        path.lineWidth = 3
        path.stroke()
        label(m.text, at: CGPoint(x: r.midX + 20, y: r.midY + 6))
      default:
        let path = NSBezierPath(roundedRect: r.insetBy(dx: -3, dy: -3), xRadius: 6, yRadius: 6)
        path.lineWidth = 2.5
        accent.withAlphaComponent(0.12).setFill()
        path.fill()
        path.stroke()
        label(m.text, at: CGPoint(x: r.minX - 3, y: r.maxY + 6))
      }
    }
  }

  private func label(_ text: String, at p: CGPoint) {
    guard !text.isEmpty else { return }
    let s = NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.white])
    let size = s.size()
    let back = CGRect(x: max(2, min(p.x, bounds.width - size.width - 14)), y: min(p.y, bounds.height - size.height - 8), width: size.width + 12, height: size.height + 6)
    accent.setFill()
    NSBezierPath(roundedRect: back, xRadius: 5, yRadius: 5).fill()
    s.draw(at: CGPoint(x: back.minX + 6, y: back.minY + 3))
  }
}

private final class AskPanel: NSPanel {
  let id: String
  private let answer: (String) -> Void

  init(id: String, text: String, answer: @escaping (String) -> Void) {
    self.id = id
    self.answer = answer
    super.init(contentRect: CGRect(x: 0, y: 0, width: 400, height: 10), styleMask: [.nonactivatingPanel, .titled, .fullSizeContentView], backing: .buffered, defer: false)
    titleVisibility = .hidden
    titlebarAppearsTransparent = true
    for b in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] { standardWindowButton(b)?.isHidden = true }
    level = .statusBar
    isFloatingPanel = true
    hidesOnDeactivate = false
    becomesKeyOnlyIfNeeded = true
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    let title = NSTextField(labelWithString: "Fry asks")
    title.font = .systemFont(ofSize: 13, weight: .bold)
    let body = NSTextField(wrappingLabelWithString: String(text.prefix(600)))
    body.preferredMaxLayoutWidth = 368
    let deny = NSButton(title: "Deny", target: self, action: #selector(no))
    let allow = NSButton(title: "Allow", target: self, action: #selector(yes))
    allow.bezelColor = accent
    let buttons = NSStackView(views: [deny, allow])
    let all = NSStackView(views: [title, body, buttons])
    all.orientation = .vertical
    all.alignment = .leading
    all.edgeInsets = NSEdgeInsets(top: 14, left: 16, bottom: 14, right: 16)
    all.setHuggingPriority(.required, for: .vertical)
    contentView = all
    setContentSize(CGSize(width: 400, height: all.fittingSize.height))
  }

  @objc private func yes() { answer("allow") }
  @objc private func no() { answer("deny") }
}

/// The assistant's orb (Phase 10 §7): the same states and colours as in the GNOME extension.
/// Core Animation draws it in the window server, so it moves smoothly while Fry works.
private final class Orb: Presence {
  private static let colours: [String: NSColor] = [
    "listening": NSColor(srgbRed: 0.29, green: 0.62, blue: 1, alpha: 1),
    "thinking": NSColor(srgbRed: 0.62, green: 0.45, blue: 1, alpha: 1),
    "working": accent,
    "speaking": NSColor(srgbRed: 0.24, green: 0.82, blue: 0.62, alpha: 1),
    "asking": NSColor(srgbRed: 0.96, green: 0.76, blue: 0.07, alpha: 1),
  ]
  private static let words = ["listening": "Listening…", "asking": "Yes or no?"]
  private let size: CGFloat = 132
  private let panel: NSPanel
  private let art = CALayer()
  private let words = NSTextField(wrappingLabelWithString: "")
  private let back = NSView()
  private(set) var state = "asleep"
  private(set) var text = ""
  private var leaving = 0

  init() {
    panel = showingPanel(CGRect(x: 0, y: 0, width: 560, height: 220))
    let root = NSView(frame: CGRect(x: 0, y: 0, width: 560, height: 220))
    root.wantsLayer = true
    panel.contentView = root
    root.layer?.addSublayer(art)
    back.wantsLayer = true
    back.layer?.backgroundColor = NSColor(white: 0.08, alpha: 0.88).cgColor
    back.layer?.cornerRadius = 14
    words.textColor = .white
    words.font = .systemFont(ofSize: 14, weight: .medium)
    words.alignment = .center
    words.maximumNumberOfLines = 3
    root.addSubview(back)
    root.addSubview(words)
  }

  var visible: Bool { panel.isVisible && state != "asleep" }
  var frame: CGRect { panel.frame }

  func hide(_ hidden: Bool) {
    if state == "asleep" { return }
    if hidden { panel.orderOut(nil) } else { panel.orderFrontRegardless() }
  }

  func show(_ state: String, _ text: String?, hidden: Bool) {
    guard let colour = Orb.colours[state] else { return leave() }
    let same = self.state == state
    leaving += 1
    self.state = state
    self.text = String((text ?? Orb.words[state] ?? "").prefix(160))
    layout()
    if !same { draw(state, colour) }
    if !hidden { panel.orderFrontRegardless() }
    NSAnimationContext.runAnimationGroup { c in
      c.duration = 0.2
      panel.animator().alphaValue = 1
    }
  }

  private func leave() {
    if state == "asleep" { return }
    state = "asleep"
    text = ""
    leaving += 1
    let mine = leaving
    NSAnimationContext.runAnimationGroup({ c in
      c.duration = 0.18
      panel.animator().alphaValue = 0
    }, completionHandler: { [weak self] in
      // Woken again meanwhile.
      guard let self, self.leaving == mine else { return }
      self.panel.orderOut(nil)
      self.art.sublayers = nil
    })
  }

  /// Bottom centre of the main screen, above the Dock.
  private func layout() {
    guard let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
    words.stringValue = text
    words.isHidden = text.isEmpty
    back.isHidden = text.isEmpty
    let fit = words.sizeThatFits(CGSize(width: 480, height: 80))
    let width = panel.frame.width
    words.frame = CGRect(x: (width - fit.width) / 2, y: 12, width: ceil(fit.width), height: ceil(fit.height))
    back.frame = words.frame.insetBy(dx: -14, dy: -6)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    art.frame = CGRect(x: (width - size) / 2, y: back.frame.maxY + 6, width: size, height: size)
    CATransaction.commit()
    panel.setFrameOrigin(CGPoint(x: area.midX - width / 2, y: area.minY + 24))
  }

  private func circle(_ radius: CGFloat, from: CGFloat = 0, to: CGFloat = 2 * .pi) -> CGPath {
    let p = CGMutablePath()
    p.addArc(center: CGPoint(x: size / 2, y: size / 2), radius: radius, startAngle: from, endAngle: to, clockwise: false)
    return p
  }

  private func shape(_ path: CGPath, fill: NSColor? = nil, stroke: NSColor? = nil, width: CGFloat = 0) -> CAShapeLayer {
    let l = CAShapeLayer()
    l.frame = CGRect(x: 0, y: 0, width: size, height: size)
    l.path = path
    l.fillColor = fill?.cgColor
    l.strokeColor = stroke?.cgColor
    l.lineWidth = width
    l.lineCap = .round
    return l
  }

  private func forever(_ layer: CALayer, _ key: String, _ from: Any, _ to: Any, _ seconds: Double, back: Bool, offset: Double = 0) {
    let a = CABasicAnimation(keyPath: key)
    a.fromValue = from
    a.toValue = to
    a.duration = seconds
    a.autoreverses = back
    a.repeatCount = .infinity
    a.timeOffset = offset
    if back { a.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut) }
    layer.add(a, forKey: key)
  }

  private func draw(_ state: String, _ colour: NSColor) {
    let base = size * 0.24
    // Someone who turned motion off gets the colours, standing still.
    let still = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion && ProcessInfo.processInfo.environment["FRY_ORB_MOTION"] != "1"
    art.sublayers = nil
    let core = CALayer()
    core.frame = CGRect(x: 0, y: 0, width: size, height: size)
    for i in stride(from: 8, to: 0, by: -1) { core.addSublayer(shape(circle(base * (0.45 + CGFloat(i) * 0.11)), fill: colour.withAlphaComponent(0.05 + 0.055 * CGFloat(8 - i)))) }
    art.addSublayer(core)
    if !still { forever(core, "transform.scale", 0.95, 1.06, state == "asking" ? 0.5 : 1.3, back: true) }
    switch state {
    case "listening", "asking":
      let ring = shape(circle(base * 1.6), stroke: colour, width: 3)
      art.addSublayer(ring)
      if !still {
        forever(ring, "transform.scale", 0.94, 1.08, 1.05, back: true)
        forever(ring, "opacity", 0.9, 0.5, 1.05, back: true)
      }
    case "speaking":
      for i in 0..<3 {
        let wave = shape(circle(base * 1.1), stroke: colour, width: 2.5)
        art.addSublayer(wave)
        if still {
          wave.transform = CATransform3DMakeScale(1 + 0.25 * CGFloat(i), 1 + 0.25 * CGFloat(i), 1)
          wave.opacity = 0.8 - 0.25 * Float(i)
        } else {
          forever(wave, "transform.scale", 1, 1.75, 1.25, back: false, offset: 1.25 * Double(i) / 3)
          forever(wave, "opacity", 0.8, 0, 1.25, back: false, offset: 1.25 * Double(i) / 3)
        }
      }
    default:
      let turning = CALayer()
      turning.frame = CGRect(x: 0, y: 0, width: size, height: size)
      for head in 0..<(state == "working" ? 2 : 1) {
        for i in 0..<14 {
          let to = CGFloat(head) * .pi - CGFloat(i) * 0.12
          turning.addSublayer(shape(circle(base * 1.6, from: to - 0.12, to: to), stroke: colour.withAlphaComponent(0.95 * (1 - CGFloat(i) / 14)), width: 5 - CGFloat(i) * 0.28))
        }
      }
      art.addSublayer(turning)
      if !still { forever(turning, "transform.rotation.z", 0, 2 * Double.pi, 1.5, back: false) }
    }
  }
}

final class Overlay: NSObject {
  private var orb: Presence?
  private var look = ""
  private var panels: [NSPanel] = []
  private var marks: [Mark] = []
  private var hidden = false
  private var item: NSStatusItem?
  private var status: JSON = [:]
  private var asks: [AskPanel] = []
  private var hotkeys: [EventHotKeyRef?] = []

  func start() {
    NotificationCenter.default.addObserver(self, selector: #selector(screensChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)
    // Pause, stop and talk, as on Linux with Command for Super.
    let modifiers = UInt32(controlKey | optionKey | cmdKey)
    for (i, code) in [kVK_ANSI_P, kVK_Escape, kVK_Space].enumerated() {
      var ref: EventHotKeyRef?
      RegisterEventHotKey(UInt32(code), modifiers, EventHotKeyID(signature: 0x4652_594C, id: UInt32(i)), GetEventDispatcherTarget(), 0, &ref)
      hotkeys.append(ref)
    }
    var kind = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(GetEventDispatcherTarget(), { _, event, _ in
      var id = EventHotKeyID()
      GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &id)
      overlay.command(["toggle", "stop", "talk", "dismiss"][Int(min(id.id, 3))])
      return noErr
    }, 1, &kind, nil, nil)
  }

  private var escapeKey: EventHotKeyRef?

  /// While the assistant is there, Escape sends it away; the apps do not get the key then.
  private func escape(_ on: Bool) {
    if on == (escapeKey != nil) { return }
    if let key = escapeKey {
      UnregisterEventHotKey(key)
      escapeKey = nil
    } else {
      RegisterEventHotKey(UInt32(kVK_Escape), 0, EventHotKeyID(signature: 0x4652_594C, id: 3), GetEventDispatcherTarget(), 0, &escapeKey)
    }
  }

  fileprivate func command(_ c: String) {
    let paused = status.string("state") == "paused"
    send(["event": "shell-command", "command": c == "toggle" ? (paused ? "resume" : "pause") : c])
  }

  @objc private func screensChanged() {
    panels.forEach { $0.orderOut(nil) }
    panels = []
    refresh()
  }

  private func refresh() {
    if marks.isEmpty || hidden {
      panels.forEach { $0.orderOut(nil) }
      return
    }
    if panels.isEmpty {
      panels = NSScreen.screens.map { screen in
        let p = NSPanel(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.level = .screenSaver
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        // Clicks go to the app underneath, and the marks are not part of its tree.
        p.ignoresMouseEvents = true
        p.setAccessibilityElement(false)
        p.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        p.contentView = MarksView(frame: CGRect(origin: .zero, size: screen.frame.size))
        p.setFrame(screen.frame, display: false)
        return p
      }
    }
    for p in panels {
      (p.contentView as? MarksView)?.marks = marks
      p.orderFrontRegardless()
      p.displayIfNeeded()
    }
  }

  /// Whether a click here would press one of Fry's own buttons.
  func interactive(at point: CGPoint) -> Bool {
    let p = flipped(CGRect(origin: point, size: .zero)).origin
    return asks.contains { $0.isVisible && $0.frame.contains(p) }
  }

  private func object(_ arg: Any?) -> Any? {
    guard let s = arg as? String, let d = s.data(using: .utf8) else { return nil }
    return try? JSONSerialization.jsonObject(with: d)
  }

  func call(_ method: String, _ args: [Any]) throws -> JSON {
    switch method {
    case "Version": return ["result": "macos"]
    case "Show":
      marks = (object(args.first) as? [JSON] ?? []).map { m in
        var r = CGRect(x: m.double("x") ?? 0, y: m.double("y") ?? 0, width: m.double("w") ?? 0, height: m.double("h") ?? 0)
        // A place in the last image, not on the whole desktop.
        if m.bool("inFrame") == true { r = r.offsetBy(dx: frameOrigin.x, dy: frameOrigin.y) }
        return Mark(kind: m.string("kind") ?? "box", rect: r, text: m.string("text") ?? "")
      }
      refresh()
    case "Hide":
      hidden = (args.first as? NSNumber)?.boolValue ?? false
      orb?.hide(hidden)
      refresh()
    case "Orb":
      let s = object(args.first) as? JSON ?? [:]
      escape((s.string("state") ?? "asleep") != "asleep" && s.bool("esc") != false)
      let wanted = s.string("look") ?? "orb"
      if orb == nil || look != wanted {
        orb?.show("asleep", nil, hidden: true)
        orb = wanted == "glow" ? Light() ?? Orb() : Orb()
        look = wanted
      }
      orb?.show(s.string("state") ?? "asleep", s.string("text"), hidden: hidden)
    case "Status":
      status = object(args.first) as? JSON ?? [:]
      showStatus()
    case "Ask":
      guard let id = args.first as? String, let text = args.dropFirst().first as? String else { throw Fail("Ask needs an id and a text.") }
      dismiss(id)
      let panel = AskPanel(id: id, text: text) { [weak self] decision in
        self?.dismiss(id)
        send(["event": "shell-answer", "id": id, "decision": decision])
      }
      asks.append(panel)
      place()
      panel.orderFrontRegardless()
    case "Answered":
      if let id = args.first as? String { dismiss(id) }
    case "Clear":
      marks = []
      asks.forEach { $0.orderOut(nil) }
      asks = []
      if let item { NSStatusBar.system.removeStatusItem(item) }
      item = nil
      refresh()
    case "Marks":
      let list: [JSON] = marks.map { ["kind": $0.kind, "x": whole($0.rect.minX), "y": whole($0.rect.minY), "w": whole($0.rect.width), "h": whole($0.rect.height), "text": $0.text] }
      let state: JSON = ["marks": list, "bar": item?.button?.title ?? NSNull(), "asks": asks.map { ["id": $0.id] }, "hidden": hidden, "visible": panels.contains(where: \.isVisible), "orb": orb.flatMap { $0.state == "asleep" ? nil : $0 }.map { ["state": $0.state, "text": $0.text, "look": $0 is Light ? "glow" : "orb", "visible": $0.visible, "x": whole($0.frame.minX), "y": whole($0.frame.minY)] as JSON } ?? NSNull()]
      return ["result": String(data: (try? JSONSerialization.data(withJSONObject: state)) ?? Data(), encoding: .utf8) ?? "{}"]
    case "State": return ["result": "{\"locked\":\(screenLocked())}"]
    default: throw Fail("Unknown overlay method \(method).")
    }
    return ["result": NSNull()]
  }

  private func dismiss(_ id: String) {
    asks.filter { $0.id == id }.forEach { $0.orderOut(nil) }
    asks.removeAll { $0.id == id }
    place()
  }

  private func place() {
    guard let area = NSScreen.main?.visibleFrame else { return }
    var top = area.maxY - 10
    for a in asks {
      a.setFrameTopLeftPoint(CGPoint(x: area.maxX - a.frame.width - 12, y: top))
      top -= a.frame.height + 8
    }
  }

  private func showStatus() {
    if status.string("state") == "stopped" {
      if let item { NSStatusBar.system.removeStatusItem(item) }
      item = nil
      return
    }
    let item = self.item ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    self.item = item
    let paused = status.string("state") == "paused"
    let app = status.string("app").map { " · \($0)" } ?? ""
    let watching = status.string("state") == "watching"
    item.button?.title = paused ? "Fry ❚❚" : watching ? "" : "Fry ●\(app)"
    // Red for as long as Fry sees what the user does.
    item.button?.attributedTitle = watching ? NSAttributedString(string: "Fry ● watching", attributes: [.foregroundColor: NSColor.systemRed]) : NSAttributedString(string: item.button?.title ?? "")
    let menu = NSMenu()
    menu.autoenablesItems = false
    func line(_ s: String) {
      let i = NSMenuItem(title: s, action: nil, keyEquivalent: "")
      i.isEnabled = false
      menu.addItem(i)
    }
    line("\(status.int("actions") ?? 0) actions\(status.string("cost").map { " · \($0)" } ?? "")\(status.string("voice").map { " · \($0)" } ?? "")")
    for next in (status["next"] as? [String] ?? []).prefix(6) { line("next: \(next)") }
    menu.addItem(.separator())
    for (title, c) in watching ? [("Done", "stop")] : [(paused ? "Resume" : "Pause", "toggle"), ("Stop", "stop"), ("Talk", "talk")] {
      let i = NSMenuItem(title: title, action: #selector(chosen(_:)), keyEquivalent: "")
      i.target = self
      i.representedObject = c
      menu.addItem(i)
    }
    item.menu = menu
  }

  @objc private func chosen(_ sender: NSMenuItem) {
    if let c = sender.representedObject as? String { command(c) }
  }
}

let overlay = Overlay()
