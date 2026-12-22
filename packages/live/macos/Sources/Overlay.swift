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

final class Overlay: NSObject {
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
      overlay.command(["toggle", "stop", "talk"][Int(min(id.id, 2))])
      return noErr
    }, 1, &kind, nil, nil)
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
      refresh()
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
      let state: JSON = ["marks": list, "bar": item?.button?.title ?? NSNull(), "asks": asks.map { ["id": $0.id] }, "hidden": hidden, "visible": panels.contains(where: \.isVisible)]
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
    item.button?.title = paused ? "Fry ❚❚" : "Fry ●\(app)"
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
    for (title, c) in [(paused ? "Resume" : "Pause", "toggle"), ("Stop", "stop"), ("Talk", "talk")] {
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
