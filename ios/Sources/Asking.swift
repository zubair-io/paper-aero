import AuthenticationServices
import CryptoKit
import UIKit

/// Asks a home to let this phone in, on the home's own page in the system's browser sheet. A passkey
/// belongs to that address and not to this app, so it only works there.
@MainActor
final class Asking: NSObject, ASWebAuthenticationPresentationContextProviding {
  private var sheet: ASWebAuthenticationSession?

  /// Nil when the person closed the sheet or said no.
  func ask(_ origin: URL, at connect: String, as device: String) async throws -> (Invitation, proof: String)? {
    let proof = Self.random()
    let state = Self.random()
    let page = origin.at(connect).appending(queryItems: [
      URLQueryItem(name: "name", value: device),
      URLQueryItem(name: "state", value: state),
      URLQueryItem(name: "challenge", value: Self.base64URL(Data(SHA256.hash(data: Data(proof.utf8))))),
      URLQueryItem(name: "back", value: "\(AppLink.scheme)://pair"),
    ])
    guard let answer = try await show(page) else { return nil }
    let items = URLComponents(url: answer, resolvingAgainstBaseURL: false)?.queryItems ?? []
    if items.contains(where: { $0.name == "error" }) { return nil }
    guard let invitation = Invitation(answer.absoluteString), invitation.state == state, invitation.home == origin
    else { throw Problem.refused("That answer wasn’t for this phone. Try once more.") }
    return (invitation, proof)
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    return scenes.compactMap(\.keyWindow).first ?? ASPresentationAnchor(windowScene: scenes[0])
  }

  private func show(_ url: URL) async throws -> URL? {
    defer { sheet = nil }
    return try await withCheckedThrowingContinuation { (done: CheckedContinuation<URL?, Error>) in
      let sheet = ASWebAuthenticationSession(url: url, callback: .customScheme(AppLink.scheme)) { answer, error in
        if let answer {
          done.resume(returning: answer)
        } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
          done.resume(returning: nil)
        } else {
          done.resume(throwing: Problem.refused("The sign-in page didn’t open. Try once more."))
        }
      }
      sheet.presentationContextProvider = self
      // The sign-in stays out of Safari, and Safari's stays out of here.
      sheet.prefersEphemeralWebBrowserSession = true
      self.sheet = sheet
      sheet.start()
    }
  }

  private static func random() -> String {
    SymmetricKey(size: .bits256).withUnsafeBytes { base64URL(Data($0)) }
  }

  private static func base64URL(_ data: Data) -> String {
    data.base64EncodedString().replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
  }
}
