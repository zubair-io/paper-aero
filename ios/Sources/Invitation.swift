import Foundation

/// What the code on the computer says: `paperaero://pair?home=https://my-mac.local:8788&code=…&print=…`
struct Invitation: Equatable, Identifiable {
  let home: Home
  let code: String

  var id: String { code }

  init?(_ text: String) {
    guard let link = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
      link.scheme == AppLink.scheme, link.host == "pair"
    else { return nil }
    func value(_ name: String) -> String? { link.queryItems?.first { $0.name == name }?.value }
    guard let address = value("home"), let code = value("code"), code.wholeMatch(of: /[\w-]{20,128}/) != nil
    else { return nil }
    let print = value("print")?.lowercased()
    if let print, print.wholeMatch(of: /[0-9a-f]{64}/) == nil { return nil }
    guard let home = Home(kind: .paperAero, address: address, fingerprint: print) else { return nil }
    self.home = home
    self.code = code
  }

  /// The page there trades the code for a sign-in. What's after the # never reaches a log.
  var url: URL {
    var parts = URLComponents(url: home.origin, resolvingAgainstBaseURL: false)!
    parts.path = "/pair"
    parts.fragment = code
    return parts.url!
  }
}

enum AppLink {
  static let scheme = "paperaero"
  /// The page asks for the list of homes.
  static func isHomes(_ url: URL) -> Bool { url.scheme == scheme && url.host() == "homes" }
}
