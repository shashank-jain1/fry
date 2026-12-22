// One frame of the screen, without Fry's own marks and without the windows it must not see.
import AppKit
import CoreText
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

private final class Box<T> { var value: T?; var error: Error? }
private struct Late: Error {}

/// Wait for an async call from a plain thread.
private func wait<T>(_ seconds: Double, _ work: @escaping () async throws -> T) throws -> T {
  let box = Box<T>()
  let done = DispatchSemaphore(value: 0)
  Task.detached {
    do { box.value = try await work() } catch { box.error = error }
    done.signal()
  }
  guard done.wait(timeout: .now() + seconds) == .success else { throw Late() }
  if let e = box.error { throw Fail("No screen image: \(e.localizedDescription)") }
  return box.value!
}

private func displayBounds() -> [(CGDirectDisplayID, CGRect)] {
  var count: UInt32 = 0
  var ids = [CGDirectDisplayID](repeating: 0, count: 16)
  guard CGGetActiveDisplayList(16, &ids, &count) == .success else { return [] }
  return ids.prefix(Int(count)).map { ($0, CGDisplayBounds($0)) }
}

/// The screen the app's window is on (most of it), else the main one.
private func display(for app: RunningApp?) -> (CGDirectDisplayID, CGRect) {
  let main = (CGMainDisplayID(), CGDisplayBounds(CGMainDisplayID()))
  guard let w = app?.focusedWindow, let f = (try? Attributes(w))?.frame else { return main }
  func area(_ r: CGRect) -> CGFloat { r.isNull ? 0 : r.width * r.height }
  guard let best = displayBounds().max(by: { area($0.1.intersection(f)) < area($1.1.intersection(f)) }), area(best.1.intersection(f)) > 0 else { return main }
  return best
}

func frame(_ p: JSON) throws -> JSON {
  guard CGPreflightScreenCaptureAccess() else { throw Fail("Screen images need Screen Recording permission for \(hostName() ?? "your terminal"): System Settings › Privacy & Security › Screen & System Audio Recording. The accessibility tree works without it.") }
  let app = try p.string("app").map(findApp)
  if let app { bringForward(app) }
  let (id, bounds) = display(for: app)
  let hidden = Set((p["hidePids"] as? [NSNumber] ?? []).map { $0.int32Value })
  let keepOverlay = p.bool("keepOverlay") == true
  let maxWidth = max(200, min(4000, p.int("maxWidth") ?? 1280))
  let scale = min(1, CGFloat(maxWidth) / bounds.width)
  let width = Int((bounds.width * scale).rounded())
  let height = Int((bounds.height * scale).rounded())

  let step = Box<String>()
  func shot() async throws -> CGImage {
    step.value = "listing the windows"
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == id }) else { throw Fail("the screen is not available") }
    // Left out by macOS itself, wherever they are and whatever covers them.
    let out = content.applications.filter { hidden.contains($0.processID) || (!keepOverlay && $0.processID == ownPid) }
    step.value = "taking the picture"
    let config = SCStreamConfiguration()
    config.width = width
    config.height = height
    config.showsCursor = false
    config.captureResolution = .best
    return try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, excludingApplications: out, exceptingWindows: []), configuration: config)
  }
  // macOS now and then never answers one request; the next one works.
  let image: CGImage
  do { image = try wait(4, shot) } catch is Late {
    log("screen image: no answer while \(step.value ?? "starting"); asking again")
    do { image = try wait(6, shot) } catch is Late { throw Fail("macOS did not give a screen image in time (\(step.value ?? "starting")). If Fry Live also runs in another window, stop it there: macOS serves only one.") }
  }
  frameOrigin = bounds.origin
  let paint = (p["paint"] as? [[NSNumber]] ?? []).filter { $0.count == 4 }.map { CGRect(x: $0[0].doubleValue, y: $0[1].doubleValue, width: $0[2].doubleValue, height: $0[3].doubleValue).offsetBy(dx: -bounds.minX, dy: -bounds.minY) }
  let grid = p.bool("grid") == true
  let final = paint.isEmpty && !grid ? image : try draw(image, width, height, scale, paint, grid)
  let data = NSMutableData()
  guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { throw Fail("The screen image could not be written.") }
  CGImageDestinationAddImage(dest, final, nil)
  guard CGImageDestinationFinalize(dest) else { throw Fail("The screen image could not be written.") }
  var out: JSON = ["png": (data as Data).base64EncodedString(), "width": final.width, "height": final.height, "screenWidth": whole(bounds.width), "screenHeight": whole(bounds.height)]
  if grid { out["grid"] = 100 }
  return out
}

private func draw(_ image: CGImage, _ w: Int, _ h: Int, _ scale: CGFloat, _ paint: [CGRect], _ grid: Bool) throws -> CGImage {
  guard let c = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else { throw Fail("The screen image could not be drawn on.") }
  c.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
  let H = CGFloat(h)
  func label(_ s: String, _ x: CGFloat, _ y: CGFloat, _ size: CGFloat, _ color: CGColor) {
    let font = CTFontCreateWithName("Menlo-Bold" as CFString, size, nil)
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: s, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font, NSAttributedString.Key(kCTForegroundColorAttributeName as String): color]))
    c.textPosition = CGPoint(x: x, y: H - y)
    CTLineDraw(line, c)
  }
  for r in paint {
    let s = CGRect(x: r.minX * scale, y: H - r.maxY * scale, width: r.width * scale, height: r.height * scale)
    c.setFillColor(CGColor(red: 0.08, green: 0.08, blue: 0.08, alpha: 1))
    c.fill(s)
    label("hidden by Fry (blackout)", s.minX + 10, r.minY * scale + 24, 12, CGColor(red: 0.9, green: 0.9, blue: 0.9, alpha: 1))
  }
  if grid {
    c.setStrokeColor(CGColor(red: 1, green: 0.37, blue: 0.12, alpha: 0.55))
    c.setLineWidth(1)
    for x in stride(from: 0, to: w, by: 100) { c.strokeLineSegments(between: [CGPoint(x: CGFloat(x) + 0.5, y: 0), CGPoint(x: CGFloat(x) + 0.5, y: H)]) }
    for y in stride(from: 0, to: h, by: 100) { c.strokeLineSegments(between: [CGPoint(x: 0, y: H - CGFloat(y) - 0.5), CGPoint(x: CGFloat(w), y: H - CGFloat(y) - 0.5)]) }
    for x in stride(from: 0, to: w, by: 100) {
      for y in stride(from: 0, to: h, by: 100) {
        let s = "\(x),\(y)"
        c.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 0.7))
        c.fill(CGRect(x: CGFloat(x) + 2, y: H - CGFloat(y) - 16, width: CGFloat(s.count) * 6.7 + 4, height: 14))
        label(s, CGFloat(x) + 4, CGFloat(y) + 13, 11, CGColor(red: 1, green: 0.8, blue: 0.6, alpha: 1))
      }
    }
  }
  guard let out = c.makeImage() else { throw Fail("The screen image could not be drawn on.") }
  return out
}

// ── permissions ─────────────────────────────────────────────────────

/// The app macOS gives Fry's permissions to: the terminal (or editor) Fry was started from.
func hostName() -> String? {
  var pid = getppid()
  for _ in 0..<24 where pid > 1 {
    if let app = NSRunningApplication(processIdentifier: pid), app.bundleURL?.pathExtension == "app", let name = app.localizedName { return name }
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
    pid = info.kp_eproc.e_ppid
  }
  return nil
}

func permissions(prompt: Bool = false, screen: Bool = false) -> JSON {
  let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
  let trusted = AXIsProcessTrustedWithOptions([key: prompt] as CFDictionary)
  var seen = CGPreflightScreenCaptureAccess()
  if !seen, prompt, screen { seen = CGRequestScreenCaptureAccess() }
  var out: JSON = ["accessibility": trusted, "screen": seen]
  if let host = hostName() { out["host"] = host }
  return out
}

func screenLocked() -> Bool {
  guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
  return (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true
}
