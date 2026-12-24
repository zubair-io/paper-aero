import Foundation

/// A Paper Aero this phone was let in to. Where it is, and what it said about itself (see CONNECTING.md).
struct Home: Codable, Hashable, Identifiable, Sendable {
  /// `https://my-mac.local:8788`, with nothing after it.
  let origin: URL
  /// SHA-256 of the certificate, in hex, when the home made its own. No other certificate will do.
  let fingerprint: String?
  let places: Places

  var id: String { origin.absoluteString }
  var name: String { origin.host() ?? id }
  var start: URL { origin.at(places.page) }

  /// Whether this address is one of its Paper Aero's pages, and not of an app around it.
  func isInside(_ url: URL) -> Bool {
    let page = places.page.hasSuffix("/") ? String(places.page.dropLast()) : places.page
    let path = url.path(percentEncoded: true)
    return url.origin == origin && (path == page || path.hasPrefix(page + "/"))
  }
}

/// What a home answers at `/.well-known/paper-aero.json`: paths on its own address.
struct Places: Codable, Hashable, Sendable {
  let version: Int
  let page: String
  let pair: String
  let leave: String
  /// Where the person lets an app in from a browser. Without it, only a code will do.
  let connect: String?

  var isUsable: Bool {
    version == 1 && [page, pair, leave, connect ?? "/"].allSatisfy { path in
      path.wholeMatch(of: /\/(?:[\w~%.-][\w~%.\/-]*)?/) != nil
    }
  }
}

extension URL {
  /// What the person typed, as an address to look at.
  static func typed(_ text: String) -> URL? {
    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return URL(string: text.contains("://") ? text : "https://\(text)")?.origin
  }

  /// Scheme, host and port of an https address. Nil for anything else.
  var origin: URL? {
    guard scheme?.lowercased() == "https", let host = host(), !host.isEmpty, user() == nil else { return nil }
    var parts = URLComponents()
    parts.scheme = "https"
    parts.host = host.lowercased()
    parts.port = port == 443 ? nil : port
    return parts.url
  }

  func at(_ path: String) -> URL {
    var parts = URLComponents(url: self, resolvingAgainstBaseURL: false)!
    parts.percentEncodedPath = path
    return parts.url!
  }
}
