import Foundation
import Testing

@testable import Paper_Aero

private let code = "4iN1aqm0rJbVxZ_T-6mW3cVd0R5y7uQ8pLk2hGfDsAe"
private let print = String(repeating: "0a", count: 32)

private func link(_ home: String, code: String = code, more: String = "") -> String {
  "paperaero://pair?home=\(home)&code=\(code)\(more)"
}

@Suite struct Invitations {
  @Test func readsWhatTheComputerShows() throws {
    let home = "https%3A%2F%2Fmy-mac.local%3A8788"
    let invitation = try #require(Invitation(" \(link(home, more: "&print=\(print)"))\n"))
    #expect(invitation.home.id == "https://my-mac.local:8788")
    #expect(invitation.home.name == "my-mac.local")
    #expect(invitation.home.fingerprint == print)
    #expect(invitation.url.absoluteString == "https://my-mac.local:8788/pair#\(code)")
  }

  @Test func aPublicHomeNeedsNoFingerprint() throws {
    #expect(try #require(Invitation(link("https://aero.example.com"))).home.fingerprint == nil)
  }

  @Test(arguments: [
    "", "hello", "https://aero.example.com/pair?code=\(code)",
    link("http://my-mac.local:8788"),
    link("javascript:alert(1)"),
    link("https://me@my-mac.local"),
    link("https://my-mac.local", code: "short"),
    link("https://my-mac.local", more: "&print=nothex"),
    "paperaero://pair?code=\(code)",
    "paperaero://homes?home=https://my-mac.local&code=\(code)",
  ])
  func turnsAwayAnythingElse(text: String) {
    #expect(Invitation(text) == nil)
  }
}

@Suite struct HomeAddresses {
  @Test(arguments: ["maple.example.com", " https://Maple.example.com/ ", "https://maple.example.com:443/chat?x=1"])
  func areTheSameHoweverTyped(address: String) throws {
    let home = try #require(Home(kind: .justMaple, address: address))
    #expect(home.id == "https://maple.example.com")
    #expect(home.start.absoluteString == "https://maple.example.com/chat")
  }

  @Test(arguments: ["", "http://maple.example.com", "file:///etc"])
  func mustBeHttps(address: String) {
    #expect(Home(kind: .justMaple, address: address) == nil)
  }

  @Test func onlyJustMapleIsToldToLeaveOutItsNavigation() throws {
    #expect(try #require(Home(kind: .justMaple, address: "a.example.com")).userAgent.hasPrefix("JustMapleApp/"))
    let own = try #require(Home(kind: .paperAero, address: "a.example.com")).userAgent
    #expect(own.hasPrefix("PaperAero/") && !own.contains("JustMapleApp"))
  }
}

@MainActor @Suite struct KnownHomes {
  @Test func openAgainWhereTheyWereLeft() throws {
    let kept = try #require(UserDefaults(suiteName: UUID().uuidString))
    let mac = try #require(Invitation(link("https://my-mac.local:8788", more: "&print=\(print)")))
    let maple = try #require(Home(kind: .justMaple, address: "maple.example.com"))
    let homes = Homes(kept: kept)
    #expect(homes.page == nil)
    homes.accept(mac)
    homes.open(maple)
    homes.accept(mac)
    let again = Homes(kept: kept)
    #expect(again.known == [mac.home, maple])
    #expect(again.page?.home == mac.home)
  }

  @Test func aJustMapleSignInIsKeptFromThePage() throws {
    let home = try #require(Home(kind: .justMaple, address: "maple.example.com"))
    let cookie = try #require(HTTPCookie(properties: SignIn.properties("secret", home)))
    #expect(cookie.isHTTPOnly && cookie.isSecure && cookie.sameSitePolicy == .sameSiteLax)
    #expect(cookie.domain == "maple.example.com")
  }
}
