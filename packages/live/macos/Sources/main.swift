// The driver's loop: requests from Fry on stdin, answers and events on stdout.
import AppKit
import ApplicationServices

setbuf(stdout, nil)
// Fry going away is noticed on stdin; a broken pipe must not end the driver before it cleans up.
signal(SIGPIPE, SIG_IGN)
// The limit for every accessibility message this process sends is set on first use.
_ = systemWide

/// One at a time: reading, acting and typing happen in the order Fry asked for them.
let work = DispatchQueue(label: "work", qos: .userInitiated)
/// Questions that must not wait behind an action.
let side = DispatchQueue(label: "side", qos: .userInitiated, attributes: .concurrent)
let voiceQueue = DispatchQueue(label: "listen", qos: .userInitiated)
var voice: Voice?
var player: Player?

func needsAccessibility() throws {
  if !AXIsProcessTrusted() { throw Fail("Fry needs Accessibility permission: System Settings › Privacy & Security › Accessibility, then turn on \(hostName() ?? "your terminal").") }
}

func cleanUp() {
  voice?.stop()
  player?.stop()
  waking.undo()
}

func handle(_ method: String, _ p: JSON) throws -> JSON {
  switch method {
  case "hello":
    return ["version": VERSION, "backend": "macos", "platform": "macos", "shell": "macos", "apps": runningApps().count, "permissions": permissions()]
  case "permissions": return permissions(prompt: p.bool("prompt") ?? false, screen: p.bool("screen") ?? false)
  case "takeover": return ["available": takeover.start()]
  case "watch":
    takeover.watch(p.bool("on") ?? true)
    return ["ok": takeover.start()]
  case "record":
    let on = p.bool("on") ?? true
    guard takeover.start() else { throw Fail("macOS does not let Fry see what you press: System Settings › Privacy & Security › Accessibility.") }
    takeover.record(on)
    return ["ok": true, "keys": true]
  case "locked": return ["locked": screenLocked()]
  case "start_input":
    try needsAccessibility()
    takeover.start()
    return [:]
  case "listen":
    voice?.stop()
    voice = nil
    voice = try Voice(p)
    return ["ok": true, "microphone": Voice.microphoneName]
  case "unlisten":
    voice?.stop()
    voice = nil
    return ["ok": true]
  case "mute":
    voice?.mute(p.bool("on") ?? true, keepMs: p.int("keepMs") ?? 0)
    return ["ok": true]
  case "stream":
    guard let voice else { throw Fail("Fry is not listening.") }
    voice.stream(p.bool("on") ?? true, backMs: p.int("backMs") ?? 0)
    return ["ok": true]
  case "play":
    let rate = p.int("rate") ?? 24000
    guard let sound = Data(base64Encoded: p.string("pcm") ?? "") else { throw Fail("The sound could not be read.") }
    if player?.rate != rate {
      player?.stop()
      player = try Player(rate: rate)
    }
    try player?.play(sound)
    return ["ok": true]
  case "hush":
    player?.stop()
    return ["ok": true]
  case "open_app": return try openApp(p.string("name") ?? "")
  default: break
  }
  try needsAccessibility()
  switch method {
  case "apps": return ["apps": listApps()]
  case "tree":
    let app = try findApp(p.string("app") ?? "")
    let t = try hands.tree(app, maxNodes: p.int("maxNodes") ?? MAX_NODES)
    return ["app": app.name, "pid": Int(app.pid), "root": t.root, "truncated": t.truncated, "messages": t.messages]
  case "act": return try hands.act(p)
  case "bounds": return try hands.bounds(p)
  case "activate":
    let app = try findApp(p.string("app") ?? "")
    return ["ok": bringForward(app, window: app.focusedWindow)]
  case "keys": return try input.keys(p)
  case "pointer": return try input.pointer(p)
  case "settle":
    let app = try findApp(p.string("app") ?? "")
    return activity.settle(app, quiet: (p.double("quietMs") ?? 120) / 1000, limit: (p.double("maxMs") ?? 1500) / 1000, first: (p.double("firstMs") ?? 80) / 1000)
  case "frame": return try frame(p)
  default: throw Fail("Unknown method \(method).")
  }
}

func answer(_ id: Int, _ method: String, _ p: JSON) {
  do {
    let result = try autoreleasepool { try handle(method, p) }
    // A plain list on the wire, as the Linux helper sends it.
    send(["id": id, "result": method == "apps" ? result["apps"]! : result])
  } catch let e as Fail {
    send(["id": id, "error": e.message])
  } catch {
    send(["id": id, "error": error.localizedDescription])
  }
}

func dispatch(_ line: String) {
  guard let data = line.data(using: .utf8), let req = (try? JSONSerialization.jsonObject(with: data)) as? JSON, let id = req.int("id"), let method = req.string("method") else {
    send(["event": "error", "message": "A request was not JSON."])
    return
  }
  let p = req["params"] as? JSON ?? [:]
  switch method {
  case "stop":
    DispatchQueue.main.async {
      cleanUp()
      send(["id": id, "result": ["ok": true]])
      exit(0)
    }
  case "shell":
    DispatchQueue.main.async {
      do { send(["id": id, "result": try overlay.call(p.string("method") ?? "", p["args"] as? [Any] ?? [])]) }
      catch { send(["id": id, "error": (error as? Fail)?.message ?? error.localizedDescription]) }
    }
  case "listen", "unlisten", "mute", "stream", "play", "hush": voiceQueue.async { answer(id, method, p) }
  case "hello", "permissions", "takeover", "watch", "locked", "apps", "open_app": side.async { answer(id, method, p) }
  default: work.async { answer(id, method, p) }
  }
}

let app = NSApplication.shared
// No Dock icon, and it never takes the focus from the app being driven.
app.setActivationPolicy(.accessory)

DistributedNotificationCenter.default().addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { _ in send(["event": "screen-locked"]) }

let reader = Thread {
  while let line = readLine(strippingNewline: true) {
    if !line.isEmpty { dispatch(line) }
  }
  // Fry went away.
  DispatchQueue.main.async {
    cleanUp()
    exit(0)
  }
}
reader.name = "requests"
reader.start()

DispatchQueue.main.async {
  overlay.start()
  send(["event": "ready", "version": VERSION, "backend": "macos"])
}
app.run()
