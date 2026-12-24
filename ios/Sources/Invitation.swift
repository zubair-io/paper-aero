import Foundation

/// What the code on the computer says: `paperaero://pair?home=https://my-mac.local:8788&code=…&print=…`
struct Invitation: Equatable, Identifiable, Sendable {
  let home: URL
  let fingerprint: String?
  let code: String
  /// Only in an answer to this app's own question.
  let state: String?

  var id: String { code }
  var name: String { home.host() ?? home.absoluteString }

  init?(_ text: String) {
    guard let link = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
      link.scheme == AppLink.scheme, link.host == "pair"
    else { return nil }
    func value(_ name: String) -> String? { link.queryItems?.first { $0.name == name }?.value }
    guard let home = value("home").flatMap({ URL(string: $0)?.origin }), let code = value("code"),
      code.wholeMatch(of: /[\w-]{20,128}/) != nil
    else { return nil }
    let print = value("print")?.lowercased()
    if let print, print.wholeMatch(of: /[0-9a-f]{64}/) == nil { return nil }
    self.home = home
    self.code = code
    fingerprint = print
    state = value("state")
  }
}

/// Links a home's pages use to talk to the app around them.
enum AppLink {
  static let scheme = "paperaero"
  case homes
  /// The sign-in here ended.
  case connect

  init?(_ url: URL) {
    guard url.scheme == Self.scheme else { return nil }
    switch url.host() {
    case "homes": self = .homes
    case "connect": self = .connect
    default: return nil
    }
  }
}
