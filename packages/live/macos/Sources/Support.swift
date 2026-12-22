// Fry Live's macOS driver (Phase 9): the same JSON-lines protocol as the Linux helper
// (Phase 8 §8). It only reads, acts and waits. Everything that decides (what to show, what to
// hide, what needs the user's approval) is done by Fry in TypeScript.
import AppKit
import ApplicationServices

let VERSION = 2

typealias JSON = [String: Any]

/// A request that cannot be done, said in words Fry can show.
struct Fail: Error {
  let message: String
  init(_ message: String) { self.message = message }
}

private let outLock = NSLock()

/// JSON takes no NaN or infinity, and some apps report them.
private func clean(_ value: Any) -> Any {
  switch value {
  case let d as Double: return d.isFinite ? d : 0
  case let dict as JSON: return dict.mapValues(clean)
  case let list as [Any]: return list.map(clean)
  default: return value
  }
}

func send(_ message: JSON) {
  let safe = clean(message)
  guard JSONSerialization.isValidJSONObject(safe), var data = try? JSONSerialization.data(withJSONObject: safe, options: [.withoutEscapingSlashes]) else {
    log("a message could not be written as JSON")
    if let id = message["id"] as? Int { send(["id": id, "error": "The driver's answer could not be written."]) }
    return
  }
  data.append(10)
  outLock.lock()
  defer { outLock.unlock() }
  data.withUnsafeBytes { raw in
    var at = raw.baseAddress!
    var left = raw.count
    while left > 0 {
      let n = write(1, at, left)
      if n <= 0 { return }
      at += n
      left -= n
    }
  }
}

func log(_ text: String) {
  FileHandle.standardError.write("fry-live-helper: \(text)\n".data(using: .utf8)!)
}

func now() -> Double { ProcessInfo.processInfo.systemUptime }

func pause(_ seconds: Double) { Thread.sleep(forTimeInterval: seconds) }

/// Check something every few milliseconds until it holds or time runs out.
@discardableResult
func until(_ seconds: Double, every: Double = 0.01, _ test: () -> Bool) -> Bool {
  let end = now() + seconds
  while true {
    if test() { return true }
    if now() >= end { return false }
    pause(every)
  }
}

func onMain<T>(_ work: () throws -> T) rethrows -> T {
  Thread.isMainThread ? try work() : try DispatchQueue.main.sync(execute: work)
}

extension Dictionary where Key == String, Value == Any {
  func string(_ key: String) -> String? { self[key] as? String }
  func double(_ key: String) -> Double? { (self[key] as? NSNumber)?.doubleValue }
  func int(_ key: String) -> Int? { (self[key] as? NSNumber)?.intValue }
  func bool(_ key: String) -> Bool? { (self[key] as? NSNumber)?.boolValue }
}
