import Foundation
import Testing

@testable import Paper_Aero

private let code = "4iN1aqm0rJbVxZ_T-6mW3cVd0R5y7uQ8pLk2hGfDsAe"
private let print = String(repeating: "0a", count: 32)

private func link(_ home: String, code: String = code, more: String = "") -> String {
  "paperaero://pair?home=\(home)&code=\(code)\(more)"
}

private func places(page: String = "/", connect: String? = nil) -> Places {
  Places(version: 1, page: page, pair: "/api/pair", leave: "/api/leave", connect: connect)
}

private func home(_ address: String, page: String = "/") throws -> Home {
  Home(origin: try #require(URL.typed(address)), fingerprint: nil, places: places(page: page))
}

@Suite struct Invitations {
  @Test func readsWhatTheComputerShows() throws {
    let home = "https%3A%2F%2Fmy-mac.local%3A8788"
    let invitation = try #require(Invitation(" \(link(home, more: "&print=\(print)"))\n"))
    #expect(invitation.home.absoluteString == "https://my-mac.local:8788")
    #expect(invitation.name == "my-mac.local")
    #expect(invitation.fingerprint == print)
    #expect(invitation.code == code)
    #expect(invitation.state == nil)
  }

  @Test func readsTheAnswerToItsOwnQuestion() throws {
    let answer = try #require(Invitation(link("https://aero.example.com", more: "&state=mine")))
    #expect(answer.fingerprint == nil)
    #expect(answer.state == "mine")
  }

  @Test(arguments: [
    "", "hello", "https://aero.example.com/pair?code=\(code)",
    link("http://my-mac.local:8788"),
    link("javascript:alert(1)"),
    link("https://me@my-mac.local"),
    link("https://my-mac.local", code: "short"),
    link("https://my-mac.local", more: "&print=nothex"),
    "paperaero://pair?code=\(code)",
    "paperaero://pair?error=denied&state=mine",
    "paperaero://homes?home=https://my-mac.local&code=\(code)",
  ])
  func turnsAwayAnythingElse(text: String) {
    #expect(Invitation(text) == nil)
  }
}

@Suite struct Addresses {
  @Test(arguments: ["aero.example.com", " https://Aero.example.com/ ", "https://aero.example.com:443/chat?x=1"])
  func areTheSameHoweverTyped(address: String) {
    #expect(URL.typed(address)?.absoluteString == "https://aero.example.com")
  }

  @Test(arguments: ["", "http://aero.example.com", "file:///etc"])
  func mustBeHttps(address: String) {
    #expect(URL.typed(address) == nil)
  }
}

@Suite struct WhatAHomeSays {
  @Test func readsIt() throws {
    let file = #"{"version":1,"page":"/","api":"/api","pair":"/api/pair","connect":"/connect","leave":"/api/leave"}"#
    let said = try JSONDecoder().decode(Places.self, from: Data(file.utf8))
    #expect(said.isUsable && said.connect == "/connect")
  }

  @Test(arguments: ["", "chat", "//evil.example", "https://evil.example", "/chat?x=1", "/chat#x", "/\\evil.example"])
  func onlyItsOwnPathsWillDo(path: String) {
    #expect(!places(page: path).isUsable)
    #expect(!places(connect: path).isUsable)
  }

  @Test func paperAeroCanBeOnePartOfAnotherApp() throws {
    let part = try home("example.com", page: "/chat")
    #expect(part.start.absoluteString == "https://example.com/chat")
    for (address, isInside) in [
      ("https://example.com/chat", true), ("https://example.com/chat/notes?x=1", true),
      ("https://example.com/chatter", false), ("https://example.com/settings", false), ("https://other.example/chat", false),
    ] {
      #expect(part.isInside(try #require(URL(string: address))) == isInside)
    }
    #expect(try home("example.com").isInside(try #require(URL(string: "https://example.com/devices"))))
  }
}

@MainActor @Suite struct KnownHomes {
  @Test func openAgainWhereTheyWereLeft() throws {
    let kept = try #require(UserDefaults(suiteName: UUID().uuidString))
    let mac = Home(origin: try #require(URL.typed("my-mac.local:8788")), fingerprint: print, places: places())
    let other = try home("example.com", page: "/chat")
    let homes = Homes(kept: kept)
    #expect(homes.page == nil)
    homes.open(mac)
    homes.open(other)
    homes.open(mac)
    let again = Homes(kept: kept)
    #expect(again.known == [mac, other])
    #expect(again.page == nil)
    again.openLast()
    #expect(again.page?.home == mac)
  }
}
