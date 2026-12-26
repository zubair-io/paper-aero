import UIKit
import XCTest

/// The same steps in the GPUI app and in the web Chat, each with a home of its own that check.sh started.
/// Nothing stops at the first miss: each step writes what it found, so the two can be compared.
@MainActor
final class SideBySideUITests: XCTestCase {
  private let patience: TimeInterval = 60

  private var isWeb = false
  private var app: XCUIApplication!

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
    // GPUI's box has a name and a value, but nothing tells iOS that it is a text view.
    let box = isWeb ? app.textViews.firstMatch : app.descendants(matching: .other).matching(NSPredicate(format: "label == 'Message Paper Aero'")).firstMatch
    note("the message box is there for VoiceOver", box.waitForExistence(timeout: patience))
    keep("\(name)-1-open")
    attach(app!.debugDescription, "\(name)-tree-open")

    // By place, so a missing accessibility tree doesn't stop the rest.
    let inBox = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: box.exists ? box.frame.midY / app.frame.height : 0.93))
    note("the keyboard stays away until you tap", !app.keyboards.firstMatch.exists)
    inBox.tap()
    let keys = app.keyboards.firstMatch
    note("the keyboard comes up", keys.waitForExistence(timeout: patience))
    settle(keys)
    keep("\(name)-2-keyboard")
    if box.exists { write("gap between box and keyboard: \(Int(keys.frame.minY - box.frame.maxY)) pt") }

    // Real keys, one at a time.
    let started = Date()
    for letter in ["H", "e", "l", "l", "o"] { press(letter) }
    app.keyboards.keys["space"].firstMatch.tap()
    write("typed 6 keys in \(String(format: "%.1f", Date().timeIntervalSince(started))) s")
    note("typed keys arrive, starting with a capital", waitForValue(box, "Hello "), said(box))
    type("teh ")
    Thread.sleep(forTimeInterval: 1)
    write("after typing teh and a space: \(said(box))")
    keep("\(name)-3-typed")
    if isWeb { app.typeText("weather 👋🏽 café") }

    let height = box.exists ? box.frame.midY / app.frame.height : 0.57
    let word = app.coordinate(withNormalizedOffset: CGVector(dx: isWeb ? 0.2 : 0.11, dy: height))
    let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.72, dy: height))
    word.doubleTap()
    note("double tap brings Copy", item("Copy").waitForExistence(timeout: 8))
    keep("\(name)-4-double-tap")
    if item("Copy").exists { item("Copy").tap() }
    Thread.sleep(forTimeInterval: 1)
    end.tap()
    Thread.sleep(forTimeInterval: 1)
    end.press(forDuration: 1.2)
    note("long press at the end brings Paste", item("Paste").waitForExistence(timeout: 5))
    if !item("Paste").exists {
      end.tap()
      note("a tap on the caret brings Paste", item("Paste").waitForExistence(timeout: 5))
    }
    keep("\(name)-5-long-press")
    if item("Paste").exists { item("Paste").tap() }
    Thread.sleep(forTimeInterval: 2)
    write("after copying the first word and pasting it at the end: \(said(box))")
    keep("\(name)-6-pasted")
    UIPasteboard.general.string = " weather 👋🏽 café"
    end.tap()
    if !item("Paste").waitForExistence(timeout: 3) { end.tap() }
    if item("Paste").waitForExistence(timeout: 5) { item("Paste").tap() }
    Thread.sleep(forTimeInterval: 2)
    write("after pasting an emoji and an accent: \(said(box))")
    word.doubleTap()
    if item("Select All").waitForExistence(timeout: 5) { item("Select All").tap() }
    Thread.sleep(forTimeInterval: 1)
    keep("\(name)-6-select-all")
    type("Hello from the phone")
    write("in the box before sending: \(said(box))")

    let send = app.buttons["Send"]
    note("Send can be found by its name", send.waitForExistence(timeout: 8))
    if send.exists { send.tap() }
    note("the message can be read by VoiceOver", text("Hello from the phone").waitForExistence(timeout: patience))
    note("the answer can be read by VoiceOver", text("I’m here.").waitForExistence(timeout: patience))
    keep("\(name)-7-sent")
    attach(app!.debugDescription, "\(name)-tree-sent")
    note("the keyboard stays up after sending", keys.exists)
    let answer = text("I’m here.")
    if answer.exists {
      answer.press(forDuration: 1.2)
      note("words in an answer can be selected", item("Copy").waitForExistence(timeout: 5))
      keep("\(name)-7-answer-pressed")
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
    }
    try? app.performAccessibilityAudit { issue in
      self.write("audit: \(issue.compactDescription) (\(issue.element?.label ?? "no element"))")
      return true
    }

    for number in 1...7 { post("Message number \(number), long enough to take more than a single line on a phone like this one.") }
    Thread.sleep(forTimeInterval: 4)
    if !keys.exists { inBox.tap() }
    Thread.sleep(forTimeInterval: 2)
    keep("\(name)-8-many")
    let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
    let half = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
    let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95))
    top.press(forDuration: 0.05, thenDragTo: half, withVelocity: .slow, thenHoldForDuration: 0.3)
    Thread.sleep(forTimeInterval: 1)
    note("the keyboard stays while you scroll over it", keys.exists)
    keep("\(name)-9-dragged")
    half.press(forDuration: 0.05, thenDragTo: bottom, withVelocity: .default, thenHoldForDuration: 0)
    Thread.sleep(forTimeInterval: 2)
    note("dragging down into the keyboard puts it away", !keys.exists)
    keep("\(name)-10-keyboard-away")
    for _ in 0..<2 { app.swipeUp(velocity: .fast) }
    Thread.sleep(forTimeInterval: 2)
    keep("\(name)-11-end")
    app.swipeDown(velocity: .default)
    Thread.sleep(forTimeInterval: 3)
    keep("\(name)-12-flicked")
    app.swipeDown(velocity: .fast)
    Thread.sleep(forTimeInterval: 3)
    keep("\(name)-13-top")
    for _ in 0..<3 { app.swipeUp(velocity: .fast) }
    Thread.sleep(forTimeInterval: 2)
    keep("\(name)-14-end-again")
  }

  /// Straight to a file on the Mac, so the notes are there even when a step stops the test.
  private func write(_ line: String) {
    guard let path = ProcessInfo.processInfo.environment["NOTES"] else { return print(line) }
    let file = FileHandle(forWritingAtPath: path)
    _ = try? file?.seekToEnd()
    try? file?.write(contentsOf: Data((line + "\n").utf8))
    try? file?.close()
  }

  private func note(_ what: String, _ isSo: Bool, _ value: Any? = nil) {
    write("\(isSo ? "yes" : "NO"): \(what)" + (isSo || value == nil ? "" : " (it says \(value ?? ""))"))
  }

  private func said(_ box: XCUIElement) -> String {
    box.exists ? "“\(box.value ?? "nothing")”" : "(the box is gone)"
  }

  /// With real keys: XCTest types only into what says it has the focus, and GPUI's box doesn't.
  private func type(_ words: String) {
    if isWeb { return app.typeText(words) }
    for letter in words { letter == " " ? app.keyboards.keys["space"].firstMatch.tap() : press(String(letter)) }
  }

  /// Says something from elsewhere, as another device would.
  private func post(_ words: String) {
    var request = URLRequest(url: URL(string: "http://localhost:8795/api/messages")!)
    request.httpMethod = "POST"
    request.setValue("http://localhost:8795", forHTTPHeaderField: "Origin")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try? JSONSerialization.data(withJSONObject: ["id": UUID().uuidString.lowercased(), "place": "main", "text": words, "files": [String](), "tz": "UTC"] as [String: Any])
    let isDone = expectation(description: words)
    URLSession.shared.dataTask(with: request) { _, _, _ in isDone.fulfill() }.resume()
    wait(for: [isDone], timeout: 10)
  }

  private func press(_ label: String) {
    let key = app.keyboards.keys.matching(NSPredicate(format: "label ==[c] %@", label)).firstMatch
    if key.waitForExistence(timeout: 10) { key.tap() } else { write("NO: a key \(label)") }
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
