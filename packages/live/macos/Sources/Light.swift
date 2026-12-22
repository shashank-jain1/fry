// The light around the screen while the assistant listens, works and speaks. One Metal shader over
// the whole screen, the same as the one in the GNOME extension. It is drawn on its own queue, so
// nothing Fry does on the main thread makes it stutter, and it swells with the user's voice.
import AppKit
import Metal
import QuartzCore

private let SHADER = """
#include <metal_stdlib>
using namespace metal;
struct Look { float2 size; float time; float born; float lively; float warm; };
constant float TAU = 6.2831853;

vertex float4 corner(uint i [[vertex_id]]) {
  float2 at[3] = { float2(-1, -1), float2(3, -1), float2(-1, 3) };
  return float4(at[i], 0, 1);
}

static float runner(float x) {
  x = fract(x);
  return max(pow(1.0 - x, 12.0), pow(x, 90.0));
}

static float3 tint(float x, float warm) {
  x = fract(x) * 5.0;
  float3 violet = mix(float3(0.56, 0.30, 1.00), float3(1.00, 0.72, 0.12), warm);
  float3 pink = mix(float3(1.00, 0.24, 0.60), float3(1.00, 0.55, 0.15), warm);
  float3 orange = float3(1.00, 0.55, 0.22);
  float3 cyan = mix(float3(0.16, 0.80, 1.00), float3(1.00, 0.86, 0.40), warm);
  float3 blue = mix(float3(0.24, 0.40, 1.00), float3(1.00, 0.62, 0.10), warm);
  float f = smoothstep(0.0, 1.0, fract(x));
  if (x < 1.0) return mix(violet, pink, f);
  if (x < 2.0) return mix(pink, orange, f);
  if (x < 3.0) return mix(orange, cyan, f);
  if (x < 4.0) return mix(cyan, blue, f);
  return mix(blue, violet, f);
}

fragment float4 light(float4 at [[position]], constant Look &u [[buffer(0)]]) {
  float2 p = at.xy - u.size * 0.5;
  float unit = min(u.size.x, u.size.y) / 1080.0;
  float round = 26.0 * unit;
  float2 q = abs(p) - u.size * 0.5 + round;
  float d = max(0.0, round - length(max(q, 0.0)) - min(max(q.x, q.y), 0.0));
  // Nothing to do in the middle, which is most of the screen.
  if (d > 420.0 * unit) return float4(0.0);
  float around = atan2(p.x / u.size.x, p.y / u.size.y) / TAU;
  float wave = 0.5 + 0.22 * sin(TAU * around * 2.0 + u.time * 1.7) + 0.16 * sin(TAU * around * 5.0 - u.time * 2.6) + 0.12 * sin(TAU * around * 9.0 + u.time * 3.9);
  // It starts at the bottom and runs up both sides until it meets at the top.
  float way = abs(around) * 2.0;
  float front = u.born * 1.25;
  float there = 1.0 - smoothstep(front - 0.22, front, way);
  float hump = (way - front + 0.1) * 9.0;
  float crest = exp(-hump * hump) * (1.0 - smoothstep(0.85, 1.0, u.born));
  float width = (24.0 + 72.0 * wave * (0.55 + 0.45 * u.lively) + 90.0 * crest) * unit;
  float3 hue = tint(around + u.time * 0.11 + 0.04 * sin(u.time * 0.9 + around * TAU * 3.0), u.warm);
  // Both edges of a corner add up, so there is no crease between them.
  float2 gap = max(u.size * 0.5 - abs(p), 0.0);
  float haze = (1.0 - (1.0 - exp(-gap.x / width)) * (1.0 - exp(-gap.y / width))) * (0.74 + 0.24 * u.lively) * (1.0 - smoothstep(240.0 * unit, 420.0 * unit, d));
  float line = exp(-d / (4.0 * unit));
  // Two lights that run along the border.
  float run = max(runner(around - u.time * 0.17), runner(around + 0.5 - u.time * 0.17));
  float3 colour = mix(hue, float3(1.0), clamp(line * 0.45 + run * line * 0.6 + crest * line, 0.0, 1.0));
  float strength = clamp((haze + line * 0.9 + run * exp(-d / (34.0 * unit)) * 0.6) * there, 0.0, 1.0);
  return float4(colour * strength, strength);
}
"""

private struct Look {
  var size = SIMD2<Float>(1, 1)
  var time: Float = 0
  var born: Float = 0
  var lively: Float = 0
  var warm: Float = 0
}

/// How loud the user is now, over the room, from 0 to 1. Written by the microphone's queue.
final class Loudness {
  private let lock = NSLock()
  private var value: Float = 0
  private var at = 0.0
  func hear(_ v: Float) {
    lock.lock()
    value = max(0, min(1, v))
    at = now()
    lock.unlock()
  }
  /// Nothing when the microphone is off or muted.
  var level: Float? {
    lock.lock()
    defer { lock.unlock() }
    return now() - at < 0.3 ? value : nil
  }
}

let loudness = Loudness()

/// What shows the assistant's state: the light, or the orb.
protocol Presence: AnyObject {
  var state: String { get }
  var text: String { get }
  var visible: Bool { get }
  var frame: CGRect { get }
  func hide(_ hidden: Bool)
  func show(_ state: String, _ text: String?, hidden: Bool)
}

/// A window that only shows: clicks go to the app underneath, and it is not part of any tree.
func showingPanel(_ frame: CGRect) -> NSPanel {
  let p = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  p.level = .screenSaver
  p.isOpaque = false
  p.backgroundColor = .clear
  p.hasShadow = false
  p.ignoresMouseEvents = true
  p.setAccessibilityElement(false)
  p.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
  p.alphaValue = 0
  return p
}

final class Light: Presence {
  private let queue: MTLCommandQueue
  private let pipeline: MTLRenderPipelineState
  private let layer = CAMetalLayer()
  private let panel: NSPanel
  private let caption: NSPanel
  private let glass = NSVisualEffectView()
  private let words = NSTextField(wrappingLabelWithString: "")
  private(set) var state = "asleep"
  private(set) var text = ""
  private var leaving = 0

  // Used on `drawing` only.
  private let drawing = DispatchQueue(label: "fry.light", qos: .userInteractive)
  private var timer: DispatchSourceTimer?
  private var look = Look()
  private var drawn = "listening"
  private var began = 0.0
  private var last = 0.0
  private var still = false

  /// Nothing on a Mac without Metal; the orb needs none.
  init?() {
    guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else { return nil }
    do {
      let library = try device.makeLibrary(source: SHADER, options: nil)
      let d = MTLRenderPipelineDescriptor()
      d.vertexFunction = library.makeFunction(name: "corner")
      d.fragmentFunction = library.makeFunction(name: "light")
      d.colorAttachments[0].pixelFormat = .bgra8Unorm
      pipeline = try device.makeRenderPipelineState(descriptor: d)
    } catch {
      log("no light around the screen: \(error.localizedDescription)")
      return nil
    }
    self.queue = queue
    panel = showingPanel(CGRect(x: 0, y: 0, width: 100, height: 100))
    caption = showingPanel(CGRect(x: 0, y: 0, width: 100, height: 40))
    layer.device = device
    layer.pixelFormat = .bgra8Unorm
    layer.isOpaque = false
    layer.framebufferOnly = true
    // Light has no sharp edges: a point is enough, and a quarter of the work on a Retina screen.
    layer.contentsScale = 1
    let view = NSView()
    view.layer = layer
    view.wantsLayer = true
    panel.contentView = view

    glass.material = .hudWindow
    glass.blendingMode = .behindWindow
    glass.state = .active
    glass.appearance = NSAppearance(named: .vibrantDark)
    glass.wantsLayer = true
    glass.layer?.cornerRadius = 22
    glass.layer?.masksToBounds = true
    words.textColor = .white
    words.font = .systemFont(ofSize: 18, weight: .medium)
    words.alignment = .center
    words.maximumNumberOfLines = 3
    glass.addSubview(words)
    caption.contentView = glass
  }

  var visible: Bool { panel.isVisible && state != "asleep" }
  var frame: CGRect { panel.frame }

  func hide(_ hidden: Bool) {
    if state == "asleep" { return }
    if hidden {
      panel.orderOut(nil)
      caption.orderOut(nil)
    } else {
      panel.orderFrontRegardless()
      if !text.isEmpty { caption.orderFrontRegardless() }
    }
  }

  func show(_ state: String, _ text: String?, hidden: Bool) {
    guard ["listening", "thinking", "working", "speaking", "asking"].contains(state) else { return leave() }
    let waking = self.state == "asleep"
    leaving += 1
    self.state = state
    self.text = String((text ?? (state == "asking" ? "Yes or no?" : "")).prefix(240))
    if waking, let screen = NSScreen.main ?? NSScreen.screens.first {
      panel.setFrame(screen.frame, display: false)
      layer.frame = CGRect(origin: .zero, size: screen.frame.size)
      layer.drawableSize = screen.frame.size
      let size = SIMD2<Float>(Float(screen.frame.width), Float(screen.frame.height))
      drawing.async { self.begin(size) }
    }
    drawing.async {
      self.drawn = state
      if self.still { self.draw() }
    }
    place()
    if !hidden {
      panel.orderFrontRegardless()
      if self.text.isEmpty { caption.orderOut(nil) } else { caption.orderFrontRegardless() }
    }
    NSAnimationContext.runAnimationGroup { c in
      c.duration = 0.12
      panel.animator().alphaValue = 1
      caption.animator().alphaValue = self.text.isEmpty ? 0 : 1
    }
  }

  private func leave() {
    if state == "asleep" { return }
    state = "asleep"
    text = ""
    leaving += 1
    let mine = leaving
    NSAnimationContext.runAnimationGroup({ c in
      c.duration = 0.28
      panel.animator().alphaValue = 0
      caption.animator().alphaValue = 0
    }, completionHandler: { [weak self] in
      // Woken again meanwhile.
      guard let self, self.leaving == mine else { return }
      self.panel.orderOut(nil)
      self.caption.orderOut(nil)
      self.drawing.async {
        self.timer?.cancel()
        self.timer = nil
      }
    })
  }

  /// The words: bottom centre, above the Dock.
  private func place() {
    guard !text.isEmpty, let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
    words.stringValue = text
    let fit = words.sizeThatFits(CGSize(width: min(720, area.width - 120), height: 100))
    let size = CGSize(width: ceil(fit.width) + 48, height: ceil(fit.height) + 24)
    caption.setFrame(CGRect(x: area.midX - size.width / 2, y: area.minY + 56, width: size.width, height: size.height), display: false)
    words.frame = CGRect(x: 24, y: 12, width: ceil(fit.width), height: ceil(fit.height))
  }

  private func begin(_ size: SIMD2<Float>) {
    // Someone who turned motion off gets the light, standing still.
    still = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion && ProcessInfo.processInfo.environment["FRY_ORB_MOTION"] != "1"
    look = Look(size: size)
    began = now()
    last = began
    timer?.cancel()
    timer = nil
    if still { return }
    let t = DispatchSource.makeTimerSource(queue: drawing)
    t.schedule(deadline: .now(), repeating: 1.0 / 60, leeway: .milliseconds(2))
    t.setEventHandler { [weak self] in self?.draw() }
    timer = t
    t.resume()
  }

  private func draw() {
    if still {
      look.time = 1
      look.born = 1
      look.lively = 0.6
      look.warm = drawn == "asking" ? 1 : 0
    } else {
      let t = now()
      let dt = Float(min(0.1, t - last))
      last = t
      // Changes of state flow into each other: nothing jumps.
      func glide(_ from: Float, _ to: Float, _ seconds: Float) -> Float { from + (to - from) * (1 - exp(-dt / seconds)) }
      look.time += dt * (drawn == "working" || drawn == "thinking" ? 2.1 : drawn == "speaking" ? 1.3 : 1)
      look.born = Float(min(1, (t - began) / 0.55))
      let beat: Float
      switch drawn {
      case "speaking": beat = 0.55 + 0.25 * sin(look.time * 7.3) + 0.2 * sin(look.time * 11.9)
      case "listening": beat = loudness.level.map { 0.25 + 1.5 * $0 } ?? 0.6 + 0.4 * sin(look.time * 2.2)
      case "asking": beat = 0.5 + 0.5 * sin(look.time * 4)
      default: beat = 0.7
      }
      look.lively = glide(look.lively, beat, 0.08)
      look.warm = glide(look.warm, drawn == "asking" ? 1 : 0, 0.18)
    }
    autoreleasepool {
      guard let drawable = layer.nextDrawable(), let buffer = queue.makeCommandBuffer() else { return }
      let pass = MTLRenderPassDescriptor()
      pass.colorAttachments[0].texture = drawable.texture
      pass.colorAttachments[0].loadAction = .clear
      pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
      pass.colorAttachments[0].storeAction = .store
      guard let encoder = buffer.makeRenderCommandEncoder(descriptor: pass) else { return }
      encoder.setRenderPipelineState(pipeline)
      encoder.setFragmentBytes(&look, length: MemoryLayout<Look>.stride, index: 0)
      encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
      encoder.endEncoding()
      buffer.present(drawable)
      buffer.commit()
    }
  }
}
