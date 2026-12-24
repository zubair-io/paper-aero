import Observation
import SwiftUI
import WebKit

/// The homes this phone knows, the one that's open, and the way in to a new one.
@MainActor @Observable
final class Homes {
  private(set) var known: [Home]
  private(set) var page: Page?
  /// The home that was open last time, until its page is made.
  private(set) var last: Home?
  /// The name of the home it's connecting to right now.
  private(set) var connecting: String?
  var problem: Problem?
  @ObservationIgnored private let kept: UserDefaults
  @ObservationIgnored private let asking = Asking()

  init(kept: UserDefaults = .standard) {
    self.kept = kept
    let known = kept.data(forKey: "homes").flatMap { try? JSONDecoder().decode([Home].self, from: $0) } ?? []
    self.known = known
    let id = kept.string(forKey: "open")
    last = known.first { $0.id == id }
  }

  /// Called once there is a screen: iOS 26 stops the app at the first tap in a web view made before that.
  func openLast() {
    guard let last else { return }
    page = Page(last)
    self.last = nil
  }

  func open(_ home: Home) {
    known.removeAll { $0.id == home.id }
    known.insert(home, at: 0)
    page = Page(home)
    last = nil
    save()
  }

  /// With an address, the person lets this phone in on the home's own page.
  func connect(to origin: URL) async {
    await comeIn(to: origin) { [asking] in
      let door = Door(origin: origin, fingerprint: nil)
      let places = try await door.places()
      guard let connect = places.connect else { throw Problem.needsCode(origin.host() ?? "") }
      guard let (invitation, proof) = try await asking.ask(origin, at: connect, as: Self.device) else { return nil }
      return try await Self.trade(invitation, proof: proof, at: door, places)
    }
  }

  /// With a code from a device that's already in.
  func accept(_ invitation: Invitation) async {
    await comeIn(to: invitation.home) {
      let door = Door(origin: invitation.home, fingerprint: invitation.fingerprint)
      return try await Self.trade(invitation, proof: nil, at: door, try await door.places())
    }
  }

  /// Also takes away the sign-in and everything the pages kept here.
  func forget(_ home: Home) async {
    known.removeAll { $0.id == home.id }
    if page?.home.id == home.id { page = nil }
    save()
    let store = WKWebsiteDataStore.default()
    let cookies = await store.httpCookieStore.allCookies().filter { $0.domain == home.name }
    await Door(origin: home.origin, fingerprint: home.fingerprint).leave(at: home.places, with: cookies)
    let all = WKWebsiteDataStore.allWebsiteDataTypes()
    let records = await store.dataRecords(ofTypes: all).filter { $0.displayName == home.name }
    await store.removeData(ofTypes: all, for: records)
    for cookie in cookies { await store.httpCookieStore.deleteCookie(cookie) }
  }

  private static var device: String { "Paper Aero on \(UIDevice.current.model)" }

  private static func trade(_ invitation: Invitation, proof: String?, at door: Door, _ places: Places) async throws -> Home {
    let cookies = try await door.pair(at: places, code: invitation.code, proof: proof, as: device)
    let store = WKWebsiteDataStore.default().httpCookieStore
    for cookie in cookies { await store.setCookie(cookie) }
    return Home(origin: door.origin, fingerprint: door.fingerprint, places: places)
  }

  private func comeIn(to origin: URL, _ way: () async throws -> Home?) async {
    guard connecting == nil else { return }
    connecting = origin.host() ?? ""
    defer { connecting = nil }
    do {
      if let home = try await way() { open(home) }
    } catch {
      problem = error as? Problem ?? .refused(error.localizedDescription)
    }
  }

  private func save() {
    kept.set(try? JSONEncoder().encode(known), forKey: "homes")
    kept.set(page?.home.id, forKey: "open")
  }
}
