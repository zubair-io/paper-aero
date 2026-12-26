import XCTest

/// The same steps in the GPUI app and in the web Chat, each with a home of its own that check.sh started.
/// Nothing stops at the first miss: each step writes what it found, so the two can be compared.
@MainActor
final class SideBySideUITests: XCTestCase {
  private let patience: TimeInterval = 60
  private var found: [String] = []

  private var isWeb = false
  private var app = XCUIApplication()

  func testGPUI() throws {
    app = XCUIApplication(bundleIdentifier: "aero.paper.gpui")
    app.launchEnvironment["PAPER_AERO_HOME"] = "http://localhost:8795"
    app.launch()
    compare("gpui")
  }

  func testWeb() throws {
    isWeb = true
    app = XCUIApplication(bundleIdentifier: "aero.paper.app")
    let link = try XCTUnwrap(ProcessInfo.processInfo.environment["LINK"], "Run this with check.sh")
    app.launch()
    XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: patience))
    app.open(try XCTUnwrap(URL(string: link)))
    XCTAssertTrue(app.alerts.buttons["Connect"].waitForExistence(timeout: patience))
    app.alerts.buttons["Connect"].tap()
    compare("web")
  }

  private func compare(_ name: String) {
    defer { attach(found.joined(separator: "\n"), "\(name)-found") }
    let box = app.textViews.firstMatch
    note("the message box is there for VoiceOver", box.waitForExistence(timeout: patience))
    keep("\(name)-1-open")
    attach(app.debugDescription, "\(name)-tree-open")

    // By place, so a missing accessibility tree doesn't stop the rest.
    let inBox = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: box.exists ? box.frame.midY / app.frame.height : 0.93))
    inBox.tap()
    let keys = app.keyboards.firstMatch
    note("the keyboard comes up", keys.waitForExistence(timeout: patience))
    settle(keys)
    keep("\(name)-2-keyboard")
    if box.exists { found.append("gap between box and keyboard: \(Int(keys.frame.minY - box.frame.maxY)) pt") }

    // Real keys, one at a time.
    let started = Date()
    for letter in ["H", "e", "l", "l", "o"] { press(letter) }
    press("space")
    found.append("typed 6 keys in \(String(format: "%.1f", Date().timeIntervalSince(started))) s")
    note("typed keys arrive, starting with a capital", waitForValue(box, "Hello "), box.value)
    app.typeText("teh ")
    Thread.sleep(forTimeInterval: 1)
    found.append("after typing teh and a space: \(String(describing: box.value ?? "nothing"))")
    keep("\(name)-3-typed")
    app.typeText("weather 👋🏽 café")
    found.append("with an emoji and an accent: \(String(describing: box.value ?? "nothing"))")

    let word = app.coordinate(withNormalizedOffset: CGVector(dx: 0.17, dy: box.exists ? box.frame.midY / app.frame.height : 0.55))
    word.doubleTap()
    note("double tap brings Copy", item("Copy").waitForExistence(timeout: 8))
    keep("\(name)-4-double-tap")
    if item("Copy").exists { item("Copy").tap() }
    Thread.sleep(forTimeInterval: 1)
    word.press(forDuration: 1.2)
    note("long press brings Paste", item("Paste").waitForExistence(timeout: 8))
    keep("\(name)-5-long-press")
    if item("Select All").exists {
      item("Select All").tap()
      Thread.sleep(forTimeInterval: 1)
      keep("\(name)-6-all-selected")
    }
    app.typeText("Hello from the phone")
    found.append("in the box before sending: \(String(describing: box.value ?? "nothing"))")

    let send = app.buttons["Send"]
    note("Send can be found by its name", send.waitForExistence(timeout: 8))
    if send.exists { send.tap() }
    note("the message can be read by VoiceOver", text("Hello from the phone").waitForExistence(timeout: patience))
    note("the answer can be read by VoiceOver", text("I’m here.").waitForExistence(timeout: patience))
    keep("\(name)-7-sent")
    attach(app.debugDescription, "\(name)-tree-sent")
    note("the keyboard stays up after sending", keys.exists)

    for number in 1...7 {
      if !keys.exists { inBox.tap() }
      app.typeText("Message number \(number), long enough to take more than a single line on a phone like this one.")
      if send.waitForExistence(timeout: 5) { send.tap() }
      Thread.sleep(forTimeInterval: 1.5)
    }
    keep("\(name)-8-many")
    let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
    let above = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95))
    middle.press(forDuration: 0.05, thenDragTo: above, withVelocity: .default, thenHoldForDuration: 0.2)
    Thread.sleep(forTimeInterval: 1)
    note("dragging down puts the keyboard away", !keys.exists)
    keep("\(name)-9-scrolled")
    app.swipeDown(velocity: .fast)
    Thread.sleep(forTimeInterval: 1.5)
    keep("\(name)-10-flicked")
  }

  /// How many frames were late while scrolling, as the system counts them.
  func testScrollingGPUI() {
    app = XCUIApplication(bundleIdentifier: "aero.paper.gpui")
    app.launchEnvironment["PAPER_AERO_HOME"] = "http://localhost:8795"
    app.launch()
    scroll()
  }

  func testScrollingWeb() {
    app = XCUIApplication(bundleIdentifier: "aero.paper.app")
    app.launch()
    scroll()
  }

  private func scroll() {
    Thread.sleep(forTimeInterval: 8)
    let options = XCTMeasureOptions()
    options.iterationCount = 3
    measure(metrics: [XCTCPUMetric(application: app), XCTMemoryMetric(application: app)], options: options) {
      app.swipeDown(velocity: .fast)
      app.swipeUp(velocity: .fast)
    }
  }

  private func note(_ what: String, _ isSo: Bool, _ value: Any? = nil) {
    found.append("\(isSo ? "yes" : "NO"): \(what)" + (isSo || value == nil ? "" : " (it says \(value ?? ""))"))
  }

  private func press(_ label: String) {
    let key = app.keyboards.keys.matching(NSPredicate(format: "label ==[c] %@", label)).firstMatch
    if key.waitForExistence(timeout: 10) { key.tap() } else { found.append("NO: a key \(label)") }
  }

  private func item(_ label: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)", label, XCUIElement.ElementType.menuItem.rawValue, XCUIElement.ElementType.button.rawValue)).firstMatch
  }

  private func text(_ words: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR value == %@", words, words)).firstMatch
  }

  private func waitForValue(_ element: XCUIElement, _ value: String) -> Bool {
    let isSo = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: element)
    return XCTWaiter.wait(for: [isSo], timeout: 10) == .completed
  }

  private func settle(_ keys: XCUIElement) {
    var last = keys.frame
    for _ in 0..<40 {
      Thread.sleep(forTimeInterval: 0.5)
      let now = keys.frame
      if now == last && now.maxY <= app.frame.maxY + 1 { return }
      last = now
    }
  }

  private func keep(_ name: String) {
    let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    picture.name = name
    picture.lifetime = .keepAlways
    add(picture)
  }

  private func attach(_ words: String, _ name: String) {
    let note = XCTAttachment(string: words)
    note.name = name
    note.lifetime = .keepAlways
    add(note)
  }
}
