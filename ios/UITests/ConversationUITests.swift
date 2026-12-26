import XCTest

/// Runs against a real home on this Mac, started by check.sh, which hands over the links.
@MainActor
final class ConversationUITests: XCTestCase {
  private let app = XCUIApplication()
  /// GitHub's Macs can take 11 seconds to bring up the keys for the first time, and longer for the first web page.
  private let patience: TimeInterval = 90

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
    XCTAssertTrue(yes.waitForExistence(timeout: patience))
    yes.tap()
  }

  /// The page can be read before it's shown, and a tap on it is lost until then. The app gives up on a page after
  /// 15 seconds, which a cold start on GitHub's Macs can take, so this presses Try again as a person would. A picture tells.
  private func waitForPage(with element: XCUIElement) {
    let again = app.buttons["Try again"]
    let end = Date(timeIntervalSinceNow: patience)
    repeat {
      if again.exists {
        keep("tried-again")
        again.tap()
      }
      if element.waitForExistence(timeout: 5), app.activityIndicators["Opening Paper Aero"].waitForNonExistence(timeout: 5), !again.exists {
        return
      }
    } while Date() < end
    XCTFail("The page never opened")
  }

  func testACodeOpensTheConversationAndItStaysOpen() throws {
    app.launch()
    XCTAssertTrue(app.buttons["Continue"].waitForExistence(timeout: patience))
    keep("1-first")

    // The right address with another certificate: nothing loads, and it says why.
    connect(try link("WRONG_LINK"))
    XCTAssertTrue(app.staticTexts["This isn’t the same computer"].waitForExistence(timeout: patience))
    keep("2-not-the-same")
    app.alerts.buttons["OK"].tap()

    connect(try link("LINK"))
    let box = app.webViews.textViews.firstMatch
    waitForPage(with: box)
    XCTAssertTrue(app.webViews.staticTexts["What’s on your mind?"].waitForExistence(timeout: patience))
    keep("3-conversation")
    box.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: patience))
    app.webViews.staticTexts["What’s on your mind?"].tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: patience))
    box.tap()
    // Before typing, because that puts the keys away in a simulator that has the Mac's keyboard.
    XCTAssertTrue(app.keyboards.keys.matching(NSPredicate(format: "label ==[c] 'a'")).firstMatch.waitForExistence(timeout: patience))
    // Both are still on their way up, so it counts once two looks half a second apart agree.
    let keys = app.keyboards.firstMatch
    func look() -> (gap: CGFloat, isUp: Bool) {
      (keys.frame.minY - box.frame.maxY, keys.frame.maxY <= app.frame.maxY + 1)
    }
    var (before, now) = (look(), look())
    let end = Date(timeIntervalSinceNow: patience)
    repeat {
      Thread.sleep(forTimeInterval: 0.5)
      (before, now) = (now, look())
    } while !(now == before && now.isUp && (0..<80).contains(now.gap)) && Date() < end
    keep("4-keyboard")
    XCTAssertTrue(now == before && now.isUp, "The keyboard never settled: \(before), \(now)")
    XCTAssertTrue((0..<80).contains(now.gap), "The box is \(now.gap) points above the keyboard")
    XCTAssertTrue(box.isHittable)
    box.typeText("Hello from the phone")
    // A busy simulator can still be typing when typeText is done, and Send would cut it short.
    let isTyped = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Hello from the phone"), object: box)
    XCTAssertEqual(XCTWaiter.wait(for: [isTyped], timeout: patience), .completed, "The box says \(box.value ?? "nothing")")
    app.webViews.buttons["Send"].tap()
    XCTAssertTrue(app.webViews.staticTexts["Hello from the phone"].waitForExistence(timeout: patience))
    XCTAssertTrue(app.webViews.staticTexts["I’m here."].waitForExistence(timeout: patience))
    keep("5-sent")

    app.terminate()
    app.launch()
    waitForPage(with: app.webViews.staticTexts["Hello from the phone"])

    app.webViews.links["Switch"].tap()
    let isListed = app.staticTexts["Open now"].waitForExistence(timeout: patience)
    keep("6-homes")
    XCTAssertTrue(isListed, "The app is in state \(app.state.rawValue)")

    // The same home by its address. Only the code says which certificate it has.
    let home = try XCTUnwrap(URLComponents(url: link("LINK"), resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "home" }?.value)
    app.textFields["Address"].tap()
    app.textFields["Address"].typeText(home)
    app.buttons["Continue"].tap()
    XCTAssertTrue(app.staticTexts["I can’t tell if this is 127.0.0.1"].waitForExistence(timeout: patience))
    keep("7-unproven")
    app.alerts.buttons["OK"].tap()
  }
}
