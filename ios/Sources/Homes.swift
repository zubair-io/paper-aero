import Foundation
import Observation
import WebKit

/// The homes this phone knows, and the one that's open.
@MainActor @Observable
final class Homes {
  private(set) var known: [Home]
  private(set) var page: Page?
  private let kept: UserDefaults

  init(kept: UserDefaults = .standard) {
    self.kept = kept
    let known = kept.data(forKey: "homes").flatMap { try? JSONDecoder().decode([Home].self, from: $0) } ?? []
    self.known = known
    let last = kept.string(forKey: "open")
    page = known.first { $0.id == last }.map { Page($0) }
  }

  func open(_ home: Home) {
    remember(home)
    page = Page(home)
    save()
  }

  func accept(_ invitation: Invitation) {
    remember(invitation.home)
    page = Page(invitation.home, first: invitation.url)
    save()
  }

  /// Also takes away the sign-in and everything the pages kept here.
  func forget(_ home: Home) async {
    known.removeAll { $0.id == home.id }
    if page?.home.id == home.id { page = nil }
    save()
    await SignIn.end(at: home)
    let store = WKWebsiteDataStore.default()
    let all = WKWebsiteDataStore.allWebsiteDataTypes()
    let records = await store.dataRecords(ofTypes: all).filter { $0.displayName == home.name }
    await store.removeData(ofTypes: all, for: records)
    for cookie in await store.httpCookieStore.allCookies() where cookie.domain == home.name {
      await store.httpCookieStore.deleteCookie(cookie)
    }
  }

  private func remember(_ home: Home) {
    known.removeAll { $0.id == home.id }
    known.insert(home, at: 0)
  }

  private func save() {
    kept.set(try? JSONEncoder().encode(known), forKey: "homes")
    kept.set(page?.home.id, forKey: "open")
  }
}
