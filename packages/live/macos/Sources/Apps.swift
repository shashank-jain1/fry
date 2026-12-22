// Running apps and their windows, bringing one forward, opening one, and noticing when an app
// has gone quiet.
import AppKit
import ApplicationServices

let ownPid = ProcessInfo.processInfo.processIdentifier

struct RunningApp {
  let running: NSRunningApplication
  let element: AXUIElement

  init(_ running: NSRunningApplication) {
    self.running = running
    element = AXUIElementCreateApplication(running.processIdentifier)
  }

  var pid: pid_t { running.processIdentifier }
  var name: String { (running.localizedName ?? running.bundleURL?.deletingPathExtension().lastPathComponent ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
  var isFrontmost: Bool { frontmostPid() == pid }

  func windows() -> [AXUIElement] { elements(element, kAXWindowsAttribute, limit: 100) ?? [] }

  var focusedWindow: AXUIElement? {
    isElement(attribute(element, kAXFocusedWindowAttribute)) ?? isElement(attribute(element, kAXMainWindowAttribute)) ?? windows().first
  }
}

func frontmostPid() -> pid_t? { NSWorkspace.shared.frontmostApplication?.processIdentifier }

/// Processes with an ordinary window on screen now, from the window server (no app is asked).
private func pidsWithWindows() -> Set<pid_t> {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  return Set(list.compactMap { w in
    guard let layer = w[kCGWindowLayer as String] as? Int, layer >= 0, layer < 20, let pid = w[kCGWindowOwnerPID as String] as? Int else { return nil }
    return pid_t(pid)
  })
}

/// Apps a person would call running: those in the Dock, and menu bar apps with a window open.
func runningApps() -> [RunningApp] {
  let shown = pidsWithWindows()
  return NSWorkspace.shared.runningApplications.filter { a in
    guard !a.isTerminated, a.processIdentifier > 0, a.processIdentifier != ownPid else { return false }
    return a.activationPolicy == .regular || (a.activationPolicy == .accessory && shown.contains(a.processIdentifier))
  }.map(RunningApp.init).filter { !$0.name.isEmpty }
}

func findApp(_ name: String) throws -> RunningApp {
  let want = name.lowercased()
  let found = runningApps().filter { $0.name.lowercased() == want || $0.running.bundleIdentifier?.lowercased() == want }
  // Two running copies: the one in front, then the one with windows.
  if found.count > 1 { return found.first(where: \.isFrontmost) ?? found.first(where: { !$0.windows().isEmpty }) ?? found[0] }
  guard let app = found.first else { throw Fail("No running app is called \"\(name)\".") }
  return app
}

/// Every app with its windows, asked at the same time so a hung app holds up nobody else.
func listApps() -> [JSON] {
  let apps = runningApps()
  let front = frontmostPid()
  var out = [JSON?](repeating: nil, count: apps.count)
  let lock = NSLock()
  DispatchQueue.concurrentPerform(iterations: apps.count) { i in
    let app = apps[i]
    AXUIElementSetMessagingTimeout(app.element, 0.4)
    let focused = app.pid == front ? isElement(attribute(app.element, kAXFocusedWindowAttribute)) : nil
    var windows: [JSON] = []
    for w in app.windows() {
      AXUIElementSetMessagingTimeout(w, 0.4)
      guard let a = try? Attributes(w) else { continue }
      let role = a.string(kAXRoleAttribute)
      guard role == "AXWindow" || role == "AXSheet" else { continue }
      var one: JSON = ["title": a.string(kAXTitleAttribute), "role": commonRole(role, a.string(kAXSubroleAttribute)), "active": focused.map { CFEqual($0, w) } ?? false]
      if a.bool(kAXMinimizedAttribute) == true { one["minimized"] = true }
      if let f = a.frame { one["frame"] = rect(f) }
      windows.append(one)
    }
    let info: JSON = ["name": app.name, "pid": Int(app.pid), "id": app.running.bundleIdentifier ?? "", "windows": windows]
    lock.lock()
    out[i] = info
    lock.unlock()
  }
  return out.compactMap { $0 }
}

func rect(_ r: CGRect) -> [Int] { [whole(r.minX), whole(r.minY), whole(r.width), whole(r.height)] }
func whole(_ v: CGFloat) -> Int { v.isFinite ? Int(max(-1_000_000, min(1_000_000, v)).rounded()) : 0 }

/// Bring an app, and one of its windows, to the front. Says whether it is there now.
@discardableResult
func bringForward(_ app: RunningApp, window: AXUIElement? = nil) -> Bool {
  if let window {
    if (attribute(window, kAXMinimizedAttribute) as? NSNumber)?.boolValue == true { set(window, kAXMinimizedAttribute, false) }
    if !(app.isFrontmost && isElement(attribute(app.element, kAXFocusedWindowAttribute)).map({ CFEqual($0, window) }) == true) {
      AXUIElementPerformAction(window, kAXRaiseAction as CFString)
      set(window, kAXMainAttribute, true)
    }
  }
  if app.isFrontmost { return true }
  if app.running.isHidden { app.running.unhide() }
  // The accessibility way works from a background program; plain activation may be refused.
  set(app.element, kAXFrontmostAttribute, true)
  if until(0.6, { app.isFrontmost }) { return true }
  app.running.activate(options: [.activateAllWindows])
  if until(0.6, { app.isFrontmost }) { return true }
  if let url = app.running.bundleURL {
    let config = NSWorkspace.OpenConfiguration()
    config.activates = true
    NSWorkspace.shared.openApplication(at: url, configuration: config, completionHandler: nil)
  }
  return until(1.0) { app.isFrontmost }
}

// ── opening ─────────────────────────────────────────────────────────

private func installedApps() -> [(name: String, url: URL)] {
  let fm = FileManager.default
  let home = fm.homeDirectoryForCurrentUser.path
  let folders = ["/Applications", "/Applications/Utilities", "\(home)/Applications", "/System/Applications", "/System/Applications/Utilities", "/System/Cryptexes/App/System/Applications", "/System/Library/CoreServices", "/System/Library/CoreServices/Applications"]
  var out: [(String, URL)] = []
  for folder in folders {
    for entry in (try? fm.contentsOfDirectory(atPath: folder)) ?? [] {
      let path = "\(folder)/\(entry)"
      if entry.hasSuffix(".app") {
        // CoreServices is mostly helpers; Finder is the one a person opens.
        if folder == "/System/Library/CoreServices", entry != "Finder.app" { continue }
        out.append((String(entry.dropLast(4)), URL(fileURLWithPath: path)))
      } else if !entry.hasPrefix("."), folder.hasSuffix("/Applications") {
        // One level down: suites keep their apps in a folder.
        for inner in (try? fm.contentsOfDirectory(atPath: path)) ?? [] where inner.hasSuffix(".app") {
          out.append((String(inner.dropLast(4)), URL(fileURLWithPath: "\(path)/\(inner)")))
        }
      }
    }
  }
  return out
}

func openApp(_ name: String) throws -> JSON {
  let want = name.lowercased().trimmingCharacters(in: .whitespaces)
  guard !want.isEmpty else { throw Fail("Name the app to open.") }
  let all = installedApps()
  func shown(_ url: URL) -> String {
    let n = FileManager.default.displayName(atPath: url.path)
    return n.hasSuffix(".app") ? String(n.dropLast(4)) : n
  }
  let url = all.first(where: { $0.name.lowercased() == want })?.url
    ?? all.first(where: { shown($0.url).lowercased() == want })?.url
    ?? (want.contains(".") ? NSWorkspace.shared.urlForApplication(withBundleIdentifier: name) : nil)
    ?? all.filter({ $0.name.lowercased().contains(want) || shown($0.url).lowercased().contains(want) }).min(by: { $0.name.count < $1.name.count })?.url
  guard let url else { throw Fail("No installed app is called \"\(name)\".") }
  let config = NSWorkspace.OpenConfiguration()
  config.activates = true
  config.promptsUserIfNeeded = true
  let done = DispatchSemaphore(value: 0)
  var problem: String?
  var opened: NSRunningApplication?
  NSWorkspace.shared.openApplication(at: url, configuration: config) { app, error in
    opened = app
    problem = error?.localizedDescription
    done.signal()
  }
  _ = done.wait(timeout: .now() + 8)
  if let problem { throw Fail("\(shown(url)) did not open: \(problem)") }
  return ["ok": true, "desktopId": opened?.bundleIdentifier ?? Bundle(url: url)?.bundleIdentifier ?? url.path, "name": opened?.localizedName ?? shown(url)]
}

// ── browsers and Electron apps ──────────────────────────────────────

/// Chromium builds its tree only when a client asks. Fry asks, and undoes it when it stops.
final class Waking {
  private let lock = NSLock()
  private var woken: [pid_t: (AXUIElement, String)] = [:]
  private static let chromium: Set<String> = ["com.google.chrome", "com.google.chrome.beta", "com.google.chrome.canary", "com.google.chrome.for.testing", "org.chromium.chromium", "com.brave.browser", "com.microsoft.edgemac", "com.vivaldi.vivaldi", "company.thebrowser.browser", "company.thebrowser.dia", "com.operasoftware.opera"]

  private var chromiumPids: [pid_t: Bool] = [:]
  /// Windows whose page never came: a dialog, or a window without one. Not waited for again.
  private var pageless: [AXUIElement] = []

  /// Turn the page's tree on, once per app, and wait for the page that is in front. A page builds
  /// its tree after it has loaded, so this looks each time; with the page there it costs a few reads.
  func wake(_ app: RunningApp) {
    lock.lock()
    let known = chromiumPids[app.pid]
    lock.unlock()
    let chromium = known ?? isChromium(app)
    if known == nil {
      lock.lock()
      chromiumPids[app.pid] = chromium
      lock.unlock()
      if chromium { turnOn(app) }
    }
    guard chromium else { return }
    if pageless.contains(where: { w in window(app).map { CFEqual($0, w) } ?? false }) { return }
    if !until(known == nil ? 4 : 1.5, every: 0.04, { hasPage(app) }), let w = window(app) { pageless = pageless.suffix(20) + [w] }
  }

  private func isChromium(_ app: RunningApp) -> Bool {
    if Waking.chromium.contains(app.running.bundleIdentifier?.lowercased() ?? "") { return true }
    return app.running.bundleURL.map { FileManager.default.fileExists(atPath: $0.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path) } ?? false
  }

  private func turnOn(_ app: RunningApp) {
    for name in ["AXManualAccessibility", "AXEnhancedUserInterface"] {
      if (attribute(app.element, name) as? NSNumber)?.boolValue == true { return }
      if set(app.element, name, true) == .success {
        lock.lock()
        woken[app.pid] = (app.element, name)
        lock.unlock()
        return
      }
    }
  }

  private func window(_ app: RunningApp) -> AXUIElement? { app.focusedWindow ?? app.windows().first }

  /// Whether the window shows a page with something in it. The browser's own small web panels do not count.
  private func hasPage(_ app: RunningApp) -> Bool {
    guard let window = window(app), let whole = (try? Attributes(window))?.frame else { return false }
    var level = [window]
    for _ in 0..<16 {
      var next: [AXUIElement] = []
      for e in level.prefix(60) {
        let children = elements(e, kAXChildrenAttribute, limit: 30) ?? []
        if (attribute(e, kAXRoleAttribute) as? String) == "AXWebArea" {
          if !children.isEmpty, let f = (try? Attributes(e))?.frame, f.width * f.height > whole.width * whole.height / 5 { return true }
          continue
        }
        next += children
      }
      if next.isEmpty { return false }
      level = next
    }
    return false
  }

  func undo() {
    lock.lock()
    defer { lock.unlock() }
    for (_, (element, name)) in woken { set(element, name, false) }
    woken = [:]
  }
}

let waking = Waking()

// ── settling ────────────────────────────────────────────────────────

/// When each app last said that something in it changed.
final class Activity {
  private let lock = NSLock()
  private var last: [pid_t: (at: Double, count: Int)] = [:]
  /// What each app had said when the latest action on it began.
  private var begun: [pid_t: (at: Double, count: Int)] = [:]
  private var closed: [pid_t: Double] = [:]
  private var observers: [pid_t: AXObserver] = [:]
  private static let notifications = [
    kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification, kAXWindowCreatedNotification,
    kAXUIElementDestroyedNotification, kAXValueChangedNotification, kAXTitleChangedNotification, kAXSelectedChildrenChangedNotification,
    kAXSelectedRowsChangedNotification, kAXSelectedTextChangedNotification, kAXRowCountChangedNotification, kAXRowExpandedNotification,
    kAXRowCollapsedNotification, kAXLayoutChangedNotification, kAXMenuOpenedNotification, kAXMenuClosedNotification, kAXSheetCreatedNotification,
    kAXCreatedNotification, kAXResizedNotification, kAXMovedNotification, "AXLoadComplete", "AXLiveRegionChanged",
  ]

  func heard(_ pid: pid_t, _ what: String) {
    lock.lock()
    last[pid] = (now(), (last[pid]?.count ?? 0) + 1)
    if what == kAXMenuClosedNotification { closed[pid] = now() }
    lock.unlock()
  }

  /// An action starts: what the app says from here on is about it.
  func begin(_ pid: pid_t) {
    lock.lock()
    begun[pid] = (now(), last[pid]?.count ?? 0)
    lock.unlock()
  }

  /// When the app last closed a menu.
  func menuClosed(_ pid: pid_t) -> Double {
    lock.lock()
    defer { lock.unlock() }
    return closed[pid] ?? 0
  }

  func state(_ pid: pid_t) -> (at: Double, count: Int) {
    lock.lock()
    defer { lock.unlock() }
    return last[pid] ?? (0, 0)
  }

  func observe(_ app: RunningApp) {
    lock.lock()
    let known = observers[app.pid] != nil
    lock.unlock()
    if known { return }
    var out: AXObserver?
    let callback: AXObserverCallback = { _, _, what, ref in activity.heard(pid_t(Int(bitPattern: ref)), what as String) }
    guard AXObserverCreate(app.pid, callback, &out) == .success, let observer = out else { return }
    let ref = UnsafeMutableRawPointer(bitPattern: Int(app.pid))
    var any = false
    for name in Activity.notifications where AXObserverAddNotification(observer, app.element, name as CFString, ref) == .success { any = true }
    guard any else { return }
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
    lock.lock()
    observers[app.pid] = observer
    lock.unlock()
  }

  /// Wait until the app has said nothing for `quiet`, or said nothing at all and answers.
  func settle(_ app: RunningApp, quiet: Double, limit: Double, first: Double) -> JSON {
    observe(app)
    let start = now()
    lock.lock()
    // The change may have been announced while the action was still being answered.
    let since = begun.removeValue(forKey: app.pid)
    let before = since.flatMap { start - $0.at < 5 ? $0.count : nil } ?? last[app.pid]?.count ?? 0
    lock.unlock()
    var asked = false
    while true {
      let t = now()
      let s = state(app.pid)
      let heard = s.count > before
      var done = false
      // Quiet for long enough, and its main thread done with what it was doing: an app that is
      // busy says nothing either.
      if heard ? t - s.at >= quiet && t - start >= 0.03 : t - start >= first {
        if asked { done = true }
        else {
          // Its main thread answers only when it is done with what it was doing.
          _ = attribute(app.element, kAXRoleAttribute)
          asked = true
          continue
        }
      }
      let late = t - start >= limit
      if done || late { return ["settled": !late, "events": s.count - before, "ms": Int((t - start) * 1000)] }
      pause(0.008)
    }
  }
}

let activity = Activity()
