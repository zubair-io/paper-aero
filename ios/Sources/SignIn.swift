import AuthenticationServices
import CryptoKit
import UIKit
import WebKit

/// Signs in to Just Maple the way its own app does. The passkey is used on the server's page in the
/// system's browser sheet, because a passkey belongs to that address and not to this app. The page
/// gives back a code that works once, and the code gets this phone a sign-in of its own.
@MainActor
final class SignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
  enum Problem: LocalizedError {
    case refused
    case unreachable(String)

    var errorDescription: String? {
      switch self {
      case .refused: "Just Maple didn’t accept that sign-in. Try once more."
      case .unreachable(let name): "I can’t reach \(name). Check the address and your connection."
      }
    }
  }

  /// The only name the server hands a code to. The sheet catches it, so no other app sees it.
  private static let callback = "maple-app"
  private static let cookie = "maple_refresh"
  private static let days = 90
  private var sheet: ASWebAuthenticationSession?

  /// False when the person closed the sheet.
  func signIn(to home: Home) async throws -> Bool {
    let verifier = Self.random(32)
    let state = Self.random(16)
    let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    let asks = home.origin.appending(path: "/").appending(queryItems: [
      URLQueryItem(name: "native_callback", value: Self.callback),
      URLQueryItem(name: "code_challenge", value: challenge),
      URLQueryItem(name: "state", value: state),
      URLQueryItem(name: "platform", value: UIDevice.current.systemName),
      URLQueryItem(name: "device_label", value: "Paper Aero on \(UIDevice.current.model)"),
    ])
    guard let answer = try await show(asks) else { return false }
    let items = URLComponents(url: answer, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
    guard let code = value("code"), value("state") == state else { throw Problem.refused }
    let token = try await Self.redeem(code, verifier: verifier, at: home)
    guard let cookie = HTTPCookie(properties: Self.properties(token, home)) else { throw Problem.refused }
    await WKWebsiteDataStore.default().httpCookieStore.setCookie(cookie)
    return true
  }

  /// Tells Just Maple this phone's sign-in is over. A home of one's own lists its phones under Devices.
  static func end(at home: Home) async {
    guard home.kind == .justMaple else { return }
    let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
    guard let token = cookies.first(where: { $0.name == cookie && $0.domain == home.name })?.value else { return }
    _ = try? await post("api/auth/logout", ["refresh_token": token], at: home)
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    return scenes.compactMap(\.keyWindow).first ?? ASPresentationAnchor(windowScene: scenes[0])
  }

  private func show(_ url: URL) async throws -> URL? {
    defer { sheet = nil }
    return try await withCheckedThrowingContinuation { (done: CheckedContinuation<URL?, Error>) in
      let sheet = ASWebAuthenticationSession(url: url, callback: .customScheme(Self.callback)) { answer, error in
        if let answer {
          done.resume(returning: answer)
        } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
          done.resume(returning: nil)
        } else {
          done.resume(throwing: error ?? Problem.refused)
        }
      }
      sheet.presentationContextProvider = self
      // The sign-in stays out of Safari, and Safari's stays out of here.
      sheet.prefersEphemeralWebBrowserSession = true
      self.sheet = sheet
      sheet.start()
    }
  }

  private static func redeem(_ code: String, verifier: String, at home: Home) async throws -> String {
    struct Answer: Decodable { let refresh_token: String }
    guard
      let (data, response) = try? await post(
        "api/auth/native-code/redeem", ["code": code, "code_verifier": verifier], at: home)
    else { throw Problem.unreachable(home.name) }
    guard response.statusCode == 200, let answer = try? JSONDecoder().decode(Answer.self, from: data)
    else { throw Problem.refused }
    return answer.refresh_token
  }

  private static func post(_ path: String, _ body: [String: String], at home: Home) async throws -> (
    Data, HTTPURLResponse
  ) {
    var request = URLRequest(url: home.origin.appending(path: path), timeoutInterval: 15)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(body)
    let session = URLSession(configuration: .ephemeral)
    defer { session.finishTasksAndInvalidate() }
    let (data, response) = try await session.data(for: request)
    guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    return (data, response)
  }

  /// Exactly as the server sets it, so the page can renew it.
  static func properties(_ token: String, _ home: Home) -> [HTTPCookiePropertyKey: Any] {
    [
      .name: cookie, .value: token, .domain: home.name, .path: "/", .secure: "TRUE",
      .sameSitePolicy: HTTPCookieStringPolicy.sameSiteLax,
      .expires: Date.now.addingTimeInterval(Double(days) * 24 * 3600),
      HTTPCookiePropertyKey("HttpOnly"): "TRUE",
    ]
  }

  private static func random(_ count: Int) -> String {
    SymmetricKey(size: .init(bitCount: count * 8)).withUnsafeBytes { base64URL(Data($0)) }
  }

  private static func base64URL(_ data: Data) -> String {
    data.base64EncodedString()
      .replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
  }
}
