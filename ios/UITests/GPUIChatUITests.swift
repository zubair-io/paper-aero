import XCTest

/// The switch for the GPUI Chat, there and back. Only a build with GPUI_CHAT=YES has it, so check.sh leaves this out of others.
@MainActor
final class GPUIChatUITests: XCTestCase {
  private let app = XCUIApplication()
  private let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
  /// As in ConversationUITests.
  private let patience: TimeInterval = 90

  override func setUp() async throws {
    continueAfterFailure = false
  }

  func testTheSwitchOpensTheOtherChatAndBack() throws {
    app.launch()
    XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: patience))
    XCTAssertTrue(app.staticTexts["Or with a code"].exists)
    keep("gpui-1-off")

    turn(on: true)
    app.launch()
    let continueOn = app.buttons["Continue"]
    XCTAssertTrue(continueOn.waitForExistence(timeout: patience))
    XCTAssertFalse(app.staticTexts["Or with a code"].exists)
    keep("gpui-2-on")

    // A link only fills the box. The person says yes to where it leads.
    let link = try XCTUnwrap(ProcessInfo.processInfo.environment["LINK"], "Run this with check.sh")
    app.open(try XCTUnwrap(URL(string: link)))
    let filled = app.descendants(matching: .any).matching(NSPredicate(format: "value BEGINSWITH 'paperaero://pair?'")).firstMatch
    XCTAssertTrue(filled.waitForExistence(timeout: patience))
    keep("gpui-3-link")
    continueOn.tap()
    // GPUI's box has a name and a value, but nothing tells iOS that it is a text view.
    let box = app.otherElements["Message Paper Aero"]
    XCTAssertTrue(box.waitForExistence(timeout: patience))
    XCTAssertTrue(app.links["Notes"].exists)
    keep("gpui-4-conversation")
    box.tap()
    // XCTest types only into what says it has the focus, and GPUI's box doesn't.
    for letter in ["h", "i"] {
      let key = app.keyboards.keys.matching(NSPredicate(format: "label ==[c] %@", letter)).firstMatch
      XCTAssertTrue(key.waitForExistence(timeout: patience))
      key.tap()
    }
    app.buttons["Send"].tap()
    XCTAssertTrue(app.staticTexts["I’m here."].waitForExistence(timeout: patience))
    keep("gpui-5-answer")

    turn(on: false)
    app.launch()
    XCTAssertTrue(app.staticTexts["Or with a code"].waitForExistence(timeout: patience))
    keep("gpui-6-off-again")
  }

  private func turn(on: Bool) {
    app.terminate()
    settings.terminate()
    settings.launch()
    for name in ["Apps", "Paper Aero"] {
      let row = settings.buttons[name].firstMatch
      for _ in 0..<10 where !(row.waitForExistence(timeout: 3) && row.isHittable) { settings.swipeUp() }
      row.tap()
    }
    let toggle = settings.switches["GPUI Chat"].firstMatch
    XCTAssertTrue(toggle.waitForExistence(timeout: patience))
    XCTAssertEqual(toggle.value as? String, on ? "0" : "1")
    // A tap in the middle of the row only presses its words.
    toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
    let isTurned = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", on ? "1" : "0"), object: toggle)
    XCTAssertEqual(XCTWaiter.wait(for: [isTurned], timeout: 10), .completed)
    keep(on ? "gpui-settings-on" : "gpui-settings-off")
    settings.terminate()
  }

  private func keep(_ name: String) {
    let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    picture.name = name
    picture.lifetime = .keepAlways
    add(picture)
  }
}
