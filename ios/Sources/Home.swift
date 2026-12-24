import Foundation

/// A Paper Aero this phone can open: one of the person's own, or the Chat in their Just Maple.
struct Home: Codable, Hashable, Identifiable, Sendable {
  enum Kind: String, Codable, Sendable { case paperAero, justMaple }

  let kind: Kind
  /// `https://my-mac.local:8788`, with nothing after it.
  let origin: URL
  /// SHA-256 of the certificate, in hex, when the home made its own. No other certificate will do.
  let fingerprint: String?

  var id: String { origin.absoluteString }
  var name: String { origin.host() ?? id }
  var start: URL { kind == .justMaple ? origin.appending(path: "chat") : origin }

  init?(kind: Kind, address: String, fingerprint: String? = nil) {
    let typed = address.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let given = URL(string: typed.contains("://") ? typed : "https://\(typed)"),
      let origin = given.origin
    else { return nil }
    self.kind = kind
    self.origin = origin
    self.fingerprint = fingerprint
  }

  /// Just Maple shows its own navigation around Chat, unless the page is in an app that says this.
  var userAgent: String {
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1"
    return (kind == .justMaple ? "JustMapleApp/\(version) " : "") + "PaperAero/\(version)"
  }
}

extension URL {
  /// Scheme, host and port of an https address. Nil for anything else.
  var origin: URL? {
    guard scheme?.lowercased() == "https", let host = host(), !host.isEmpty, user() == nil else { return nil }
    var parts = URLComponents()
    parts.scheme = "https"
    parts.host = host.lowercased()
    parts.port = port == 443 ? nil : port
    return parts.url
  }
}
