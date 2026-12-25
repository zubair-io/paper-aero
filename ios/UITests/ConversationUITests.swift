import XCTest

/// Runs against a real home on this Mac, started by check.sh, which hands over the links.
@MainActor
final class ConversationUITests: XCTestCase {
  private let app = XCUIApplication()

  override func setUp() async throws {
    continueAfterFailure = false
  }

  private func link(_ name: String) throws -> URL {
    let text = try XCTUnwrap(ProcessInfo.processInfo.environment[name], "Run this with check.sh")
    return try XCTUnwrap(URL(string: text))
  }

  private func keep(_ name: String) {
    let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    picture.name = name
    picture.lifetime = .keepAlways
    add(picture)
  }

  private func connect(_ url: URL) {
    app.open(url)
    let yes = app.alerts.buttons["Connect"]
    XCTAssertTrue(yes.waitForExistence(timeout: 10))
    yes.tap()
  }

  func testACodeOpensTheConversationAndItStaysOpen() throws {
    app.launch()
    XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: 10))
    keep("1-first")

    // The right address with another certificate: nothing loads, and it says why.
    connect(try link("WRONG_LINK"))
    XCTAssertTrue(app.staticTexts["This isn’t the same computer"].waitForExistence(timeout: 20))
    keep("2-not-the-same")
    app.alerts.buttons["OK"].tap()

    connect(try link("LINK"))
    let box = app.webViews.textViews.firstMatch
    // A simulator that was just started can take half a minute to show its first web page.
    XCTAssertTrue(box.waitForExistence(timeout: 90))
    XCTAssertTrue(app.webViews.staticTexts["What’s on your mind?"].waitForExistence(timeout: 10))
    keep("3-conversation")
    box.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
    app.webViews.staticTexts["What’s on your mind?"].tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 10))
    box.tap()
    // Before typing, because that puts the keys away in a simulator that has the Mac's keyboard.
    XCTAssertTrue(app.keyboards.keys["a"].waitForExistence(timeout: 10) || app.keyboards.keys["A"].exists)
    keep("4-keyboard")
    XCTAssertTrue(box.isHittable)
    let gap = app.keyboards.firstMatch.frame.minY - box.frame.maxY
    XCTAssertTrue((0..<80).contains(gap), "The box is \(gap) points above the keyboard")
    box.typeText("Hello from the phone")
    // A busy simulator can still be typing when typeText is done, and Send would cut it short.
    let isTyped = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Hello from the phone"), object: box)
    XCTAssertEqual(XCTWaiter.wait(for: [isTyped], timeout: 30), .completed, "The box says \(box.value ?? "nothing")")
    app.webViews.buttons["Send"].tap()
    XCTAssertTrue(app.webViews.staticTexts["Hello from the phone"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.webViews.staticTexts["I’m here."].waitForExistence(timeout: 10))
    keep("5-sent")

    app.terminate()
    app.launch()
    XCTAssertTrue(app.webViews.staticTexts["Hello from the phone"].waitForExistence(timeout: 90))

    app.webViews.links["Switch"].tap()
    let isListed = app.staticTexts["Open now"].waitForExistence(timeout: 10)
    keep("6-homes")
    XCTAssertTrue(isListed, "The app is in state \(app.state.rawValue)")

    // The same home by its address. Only the code says which certificate it has.
    let home = try XCTUnwrap(URLComponents(url: link("LINK"), resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "home" }?.value)
    app.textFields["Address"].tap()
    app.textFields["Address"].typeText(home)
    app.buttons["Continue"].tap()
    XCTAssertTrue(app.staticTexts["I can’t tell if this is 127.0.0.1"].waitForExistence(timeout: 20))
    keep("7-unproven")
    app.alerts.buttons["OK"].tap()
  }
}
