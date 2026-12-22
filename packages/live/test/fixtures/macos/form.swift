// A form for the macOS driver's tests: AppKit controls in one window, SwiftUI ones in another.
// It prints what it was told, so a test knows what really reached the app.
import AppKit
import SwiftUI

setbuf(stdout, nil)

final class Delegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate, NSTableViewDataSource, NSTableViewDelegate {
  var window: NSWindow!
  let name = NSTextField()
  let phone = NSTextField()
  let password = NSSecureTextField()
  let agree = NSButton(checkboxWithTitle: "I agree", target: nil, action: nil)
  let size = NSPopUpButton()
  let volume = NSSlider(value: 20, minValue: 0, maxValue: 100, target: nil, action: nil)
  let notes = NSTextView()
  let out = NSTextField(labelWithString: "Not sent")
  let table = NSTableView()
  var stack: NSStackView!
  var typed = 0

  func row(_ label: String, _ view: NSView) -> NSView {
    let l = NSTextField(labelWithString: label)
    let s = NSStackView(views: [l, view])
    view.widthAnchor.constraint(greaterThanOrEqualToConstant: 180).isActive = true
    return s
  }

  func applicationDidFinishLaunching(_ n: Notification) {
    let menu = NSMenu()
    let appItem = NSMenuItem()
    appItem.submenu = NSMenu(title: "Form")
    appItem.submenu!.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    menu.addItem(appItem)
    let edit = NSMenuItem()
    edit.submenu = NSMenu(title: "Edit")
    edit.submenu!.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    menu.addItem(edit)
    let file = NSMenuItem()
    file.submenu = NSMenu(title: "File")
    file.submenu!.addItem(withTitle: "Say Hello", action: #selector(hello), keyEquivalent: "h")
    menu.addItem(file)
    NSApp.mainMenu = menu

    name.delegate = self
    size.addItems(withTitles: ["Small", "Medium", "Large"])
    agree.target = self
    agree.action = #selector(agreed)
    let send = NSButton(title: "Send", target: self, action: #selector(sendIt))
    let ask = NSButton(title: "Ask me", target: self, action: #selector(askIt))
    let rebuild = NSButton(title: "Rebuild", target: self, action: #selector(rebuildIt))
    let scroll = NSScrollView()
    notes.setAccessibilityLabel("Notes")
    notes.isVerticallyResizable = true
    notes.autoresizingMask = [.width]
    scroll.documentView = notes
    scroll.hasVerticalScroller = true
    scroll.heightAnchor.constraint(equalToConstant: 60).isActive = true
    let column = NSTableColumn(identifier: .init("item"))
    column.title = "Item"
    column.width = 260
    table.addTableColumn(column)
    table.dataSource = self
    table.delegate = self
    table.setAccessibilityLabel("Items")
    let list = NSScrollView()
    list.documentView = table
    list.hasVerticalScroller = true
    list.heightAnchor.constraint(equalToConstant: 120).isActive = true
    let plate = Plate(frame: CGRect(x: 0, y: 0, width: 120, height: 24))
    plate.widthAnchor.constraint(equalToConstant: 120).isActive = true
    plate.heightAnchor.constraint(equalToConstant: 24).isActive = true
    stack = NSStackView(views: [row("Name:", name), row("Phone:", phone), row("Password:", password), agree, row("Size:", size), row("Volume:", volume), scroll, list, NSStackView(views: [send, ask, rebuild, plate]), out])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.edgeInsets = NSEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
    window = NSWindow(contentRect: CGRect(x: 80, y: 200, width: 420, height: 520), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Fry form"
    window.contentView = stack
    window.makeKeyAndOrderFront(nil)

    let swift = NSWindow(contentRect: CGRect(x: 560, y: 300, width: 340, height: 260), styleMask: [.titled, .closable], backing: .buffered, defer: false)
    swift.title = "Fry SwiftUI form"
    swift.contentView = NSHostingView(rootView: SwiftForm())
    swift.isReleasedWhenClosed = false
    swift.orderFront(nil)
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    print("ready")
  }

  func controlTextDidChange(_ n: Notification) { print("changed: \(name.stringValue)") }
  @objc func agreed() { print("agree: \(agree.state == .on)") }
  @objc func hello() { print("hello") }
  @objc func sendIt() {
    out.stringValue = "Sent: \(name.stringValue) agree=\(agree.state == .on) size=\(size.titleOfSelectedItem ?? "") volume=\(Int(volume.doubleValue)) notes=\(notes.string.count)"
    print(out.stringValue)
  }
  @objc func askIt() {
    let alert = NSAlert()
    alert.messageText = "Keep the changes?"
    alert.addButton(withTitle: "Keep")
    alert.addButton(withTitle: "Throw away")
    print("asked")
    print("answer: \(alert.runModal() == .alertFirstButtonReturn ? "keep" : "throw away")")
  }
  /// Moves every control to another place, as apps that redraw their window do.
  @objc func rebuildIt() {
    stack.insertArrangedSubview(NSTextField(labelWithString: "A new first line"), at: 0)
    print("rebuilt")
  }

  func numberOfRows(in t: NSTableView) -> Int { 10_000 }
  func tableView(_ t: NSTableView, viewFor c: NSTableColumn?, row: Int) -> NSView? {
    let cell = NSTableCellView()
    let text = NSTextField(labelWithString: "Item \(row + 1)")
    text.frame = CGRect(x: 2, y: 0, width: 240, height: 17)
    cell.addSubview(text)
    cell.textField = text
    return cell
  }
  func tableViewSelectionDidChange(_ n: Notification) { print("row: \(table.selectedRow + 1)") }
}

/// Something that takes clicks and says nothing about it to accessibility.
final class Plate: NSView {
  override func draw(_ r: NSRect) {
    NSColor.systemBlue.setFill()
    bounds.fill()
  }
  override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
  override func mouseDown(with e: NSEvent) { print("plate: \(e.clickCount)") }
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .image }
  override func accessibilityLabel() -> String? { "Plate" }
}

struct SwiftForm: View {
  @State private var city = ""
  @State private var fast = false
  @State private var result = "Nothing saved"
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      TextField("City", text: $city)
      Toggle("Fast delivery", isOn: $fast).toggleStyle(.switch)
      Button("Save") {
        result = "Saved: \(city) fast=\(fast)"
        print(result)
      }
      Text(result)
    }.padding()
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = Delegate()
app.delegate = delegate
app.run()
