// Listening (Phase 8 §14.3): the microphone to 16 kHz mono, cut into utterances by the energy of
// speech frequencies over the room's own noise. Audio stays in memory and goes to Fry once.
import AVFoundation

private let RATE = 16000
private let FRAME = 320  // 20 ms

/// A second-order filter, one of the two that keep speech frequencies.
private struct Biquad {
  let b0, b1, b2, a1, a2: Float
  var x1: Float = 0, x2: Float = 0, y1: Float = 0, y2: Float = 0

  init(highPass: Bool, _ hz: Float) {
    let w = 2 * Float.pi * hz / Float(RATE)
    let alpha = sin(w) / (2 * 0.7071)
    let c = cos(w)
    let a0 = 1 + alpha
    let k = highPass ? (1 + c) / 2 : (1 - c) / 2
    b0 = k / a0
    b1 = (highPass ? -2 * k : 2 * k) / a0
    b2 = k / a0
    a1 = -2 * c / a0
    a2 = (1 - alpha) / a0
  }

  mutating func run(_ x: Float) -> Float {
    let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
    (x2, x1, y2, y1) = (x1, x, y1, y)
    return y
  }
}

final class Voice {
  private let engine = AVAudioEngine()
  private let queue = DispatchQueue(label: "voice")
  /// macOS slows down programs without a window; one that listens must keep up.
  private let awake = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Fry is listening")
  private var timer: DispatchSourceTimer?
  private var converter: AVAudioConverter?
  private let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(RATE), channels: 1, interleaved: true)!

  private let preRoll: Int, endFrames: Int, minMs: Int, maxSamples: Int, over: Float
  private let endMs: Int, preMs: Int
  /// The start of an utterance, sent while it goes on, so Fry hears its name before the end.
  private let partial: Int
  private var partialSent = true
  private var pending: [Int16] = []
  private var ring: [Int16] = []
  private var utterance: [Int16]?
  private var recent: [Bool] = []
  private var quiet = 0
  private var floor: Float = -60
  private var high = Biquad(highPass: true, 200)
  private var low = Biquad(highPass: false, 3800)
  private var muted = false

  init(_ p: JSON) throws {
    preMs = p.int("preRollMs") ?? 300
    endMs = p.int("endSilenceMs") ?? 600
    minMs = p.int("minMs") ?? 250
    preRoll = RATE * preMs / 1000
    endFrames = max(1, endMs / 20)
    maxSamples = RATE * (p.int("maxMs") ?? 30000) / 1000
    partial = RATE * (p.int("partialMs") ?? 0) / 1000
    // How far over the room's noise counts as speech, in dB. "low" is the strict end on Linux.
    over = ["very-low": 15, "low": 12, "moderate": 9, "high": 7][p.string("likelihood") ?? "low"] ?? 12
    let source = p.string("source") ?? "default"
    if source == "default" { try microphone() }
    else if source.hasPrefix("file:") { try file(String(source.dropFirst(5))) }
    else { throw Fail("Unknown audio source \(source).") }
  }

  private func microphone() throws {
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
      let done = DispatchSemaphore(value: 0)
      AVCaptureDevice.requestAccess(for: .audio) { _ in done.signal() }
      _ = done.wait(timeout: .now() + 9)
    }
    guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else { throw Fail("Voice needs the microphone: allow \(hostName() ?? "your terminal") in System Settings › Privacy & Security › Microphone, then turn voice on again.") }
    let node = engine.inputNode
    let format = node.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else { throw Fail("There is no microphone.") }
    node.installTap(onBus: 0, bufferSize: AVAudioFrameCount(format.sampleRate / 50), format: format) { [weak self] buffer, _ in self?.take(buffer) }
    engine.prepare()
    do { try engine.start() } catch { throw Fail("The microphone could not be opened: \(error.localizedDescription)") }
    NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
      // Another microphone was plugged in or chosen.
      self?.queue.async { self?.restart() }
    }
  }

  private func restart() {
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    converter = nil
    do { try microphone() } catch { send(["event": "listen-ended", "error": (error as? Fail)?.message ?? error.localizedDescription]) }
  }

  /// A recording played in real time, standing in for a microphone.
  private func file(_ path: String) throws {
    let file: AVAudioFile
    do { file = try AVAudioFile(forReading: URL(fileURLWithPath: path)) } catch { throw Fail("The recording could not be opened: \(error.localizedDescription)") }
    guard let all = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)), (try? file.read(into: all)) != nil, let samples = convert(all) else { throw Fail("The recording could not be read.") }
    var at = 0
    let start = now()
    let t = DispatchSource.makeTimerSource(queue: queue)
    t.schedule(deadline: .now(), repeating: .milliseconds(20), leeway: .milliseconds(1))
    t.setEventHandler { [weak self] in
      guard let self else { return }
      // By the clock: a busy Mac skips ticks, and a microphone would not wait.
      let due = Int((now() - start) * Double(RATE))
      while at <= due {
        if at >= samples.count {
          self.timer?.cancel()
          self.finish()
          send(["event": "listen-ended"])
          return
        }
        self.hear(Array(samples[at..<min(at + FRAME, samples.count)]))
        at += FRAME
      }
    }
    timer = t
    t.resume()
  }

  private func convert(_ buffer: AVAudioPCMBuffer) -> [Int16]? {
    if converter == nil || converter!.inputFormat != buffer.format { converter = AVAudioConverter(from: buffer.format, to: output) }
    guard let converter, let out = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: AVAudioFrameCount(Double(buffer.frameLength) * Double(RATE) / buffer.format.sampleRate) + 64) else { return nil }
    var given = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if given {
        status.pointee = .noDataNow
        return nil
      }
      given = true
      status.pointee = .haveData
      return buffer
    }
    guard error == nil, let data = out.int16ChannelData else { return nil }
    return Array(UnsafeBufferPointer(start: data[0], count: Int(out.frameLength)))
  }

  private func take(_ buffer: AVAudioPCMBuffer) {
    guard let samples = convert(buffer), !samples.isEmpty else { return }
    queue.async { [weak self] in self?.hear(samples) }
  }

  private func hear(_ samples: [Int16]) {
    if muted { return }
    pending += samples
    while pending.count >= FRAME {
      let frame = Array(pending.prefix(FRAME))
      pending.removeFirst(FRAME)
      step(frame)
    }
  }

  private func step(_ frame: [Int16]) {
    var sum: Float = 0
    for s in frame {
      let y = low.run(high.run(Float(s) / 32768))
      sum += y * y
    }
    let level = 10 * log10(max(sum / Float(frame.count), 1e-10))
    let voiced = level > floor + over && level > -52
    // The room's noise: followed down quickly, and up slowly so speech does not become the floor.
    if level < floor { floor += (level - floor) * 0.2 } else { floor += min(level - floor, 6) * (voiced ? 0.0008 : 0.02) }
    floor = max(-80, min(-20, floor))
    recent.append(voiced)
    if recent.count > 6 { recent.removeFirst() }

    ring += frame
    if ring.count > preRoll + FRAME * 6 { ring.removeFirst(ring.count - preRoll - FRAME * 6) }
    if utterance != nil {
      utterance! += frame
      if !partialSent, let u = utterance, u.count >= partial {
        partialSent = true
        send(["event": "speech-partial", "ms": u.count * 1000 / RATE, "wav": wav(u).base64EncodedString()])
      }
      quiet = voiced ? 0 : quiet + 1
      if quiet >= endFrames || utterance!.count > maxSamples { finish() }
    } else if recent.filter({ $0 }).count >= 4 {
      // A click or a key press is shorter than this.
      utterance = ring
      quiet = 0
      partialSent = partial <= 0
      send(["event": "speech-start"])
    }
  }

  private func finish() {
    guard let data = utterance else { return }
    utterance = nil
    recent = []
    ring = []
    let silence = quiet * 20
    quiet = 0
    let ms = data.count * 1000 / RATE
    if ms - silence - preMs < minMs {
      send(["event": "speech-dropped", "ms": ms])
      return
    }
    send(["event": "speech-end", "ms": ms, "wav": wav(data).base64EncodedString()])
  }

  private func wav(_ samples: [Int16]) -> Data {
    var d = Data()
    func u32(_ v: Int) { withUnsafeBytes(of: UInt32(v).littleEndian) { d.append(contentsOf: $0) } }
    func u16(_ v: Int) { withUnsafeBytes(of: UInt16(v).littleEndian) { d.append(contentsOf: $0) } }
    let bytes = samples.count * 2
    d.append(contentsOf: "RIFF".utf8); u32(36 + bytes); d.append(contentsOf: "WAVEfmt ".utf8)
    u32(16); u16(1); u16(1); u32(RATE); u32(RATE * 2); u16(2); u16(16)
    d.append(contentsOf: "data".utf8); u32(bytes)
    samples.withUnsafeBytes { d.append(contentsOf: $0) }
    return d
  }

  func mute(_ on: Bool) {
    queue.sync {
      muted = on
      ring = []
      pending = []
      recent = []
      if on { utterance = nil }
    }
  }

  func stop() {
    ProcessInfo.processInfo.endActivity(awake)
    timer?.cancel()
    NotificationCenter.default.removeObserver(self)
    if engine.isRunning {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
  }
}
