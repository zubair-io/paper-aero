import CryptoKit
import Foundation
import UIKit

enum Problem: LocalizedError, Equatable {
  case nothingThere(String)
  case tooNew(String)
  case unreachable(String)
  case notTheSame(String)
  /// Its certificate is one nobody else vouches for, and no code said which one to expect.
  case unproven(String)
  case needsCode(String)
  case refused(String)

  var title: String {
    switch self {
    case .nothingThere(let name): "There’s no Paper Aero at \(name)"
    case .tooNew: "This app needs an update"
    case .unreachable(let name): "I can’t reach \(name)"
    case .notTheSame: "This isn’t the same computer"
    case .unproven(let name): "I can’t tell if this is \(name)"
    case .needsCode(let name): "\(name) wants a code"
    case .refused: "That didn’t work"
    }
  }

  var errorDescription: String? {
    switch self {
    case .nothingThere: "Check the address. It may also need an update."
    case .tooNew(let name): "The Paper Aero at \(name) is newer than this app."
    case .unreachable:
      "Is it on, and is this phone on the same network? iOS also has to allow Paper Aero to use your local network, under Settings, Apps, Paper Aero."
    case .notTheSame(let name): "Something else answers at \(name). If you set Paper Aero up again there, connect with a new code."
    case .unproven: "If it’s your own computer, open Paper Aero on it, then Devices, and connect with the code."
    case .needsCode: "Open Paper Aero on it, then Devices, and show the code."
    case .refused(let words): words
    }
  }
}

/// The few requests the app makes itself, to come in and to leave. The rest is up to the home's pages.
struct Door: Sendable {
  let origin: URL
  let fingerprint: String?
  private var name: String { origin.host() ?? origin.absoluteString }

  @MainActor static let agent = {
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1"
    return "PaperAero/\(version) (\(UIDevice.current.model))"
  }()

  func places() async throws -> Places {
    let (data, response, _) = try await send(URLRequest(url: origin.at("/.well-known/paper-aero.json")))
    struct Version: Decodable { let version: Int }
    guard response.statusCode == 200, let said = try? JSONDecoder().decode(Version.self, from: data)
    else { throw Problem.nothingThere(name) }
    guard said.version == 1 else { throw Problem.tooNew(name) }
    guard let places = try? JSONDecoder().decode(Places.self, from: data), places.isUsable
    else { throw Problem.nothingThere(name) }
    return places
  }

  /// Trades a code for the home's own sign-in, whatever that is, for its pages to use.
  func pair(at places: Places, code: String, proof: String?, as device: String) async throws -> [HTTPCookie] {
    var request = URLRequest(url: origin.at(places.pair))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(["code": code, "proof": proof, "name": device].compactMapValues { $0 })
    let (data, response, cookies) = try await send(request)
    guard response.statusCode == 200, !cookies.isEmpty else {
      struct Refusal: Decodable { let error: String }
      let words = try? JSONDecoder().decode(Refusal.self, from: data).error
      throw Problem.refused(words ?? "\(name) didn’t let this phone in. Try once more.")
    }
    return cookies
  }

  func leave(at places: Places, with cookies: [HTTPCookie]) async {
    guard let leave = places.leave else { return }
    var request = URLRequest(url: origin.at(leave))
    request.httpMethod = "POST"
    request.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
    for (field, value) in HTTPCookie.requestHeaderFields(with: cookies) { request.setValue(value, forHTTPHeaderField: field) }
    _ = try? await send(request)
  }

  private func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse, [HTTPCookie]) {
    var request = request
    request.timeoutInterval = 15
    request.setValue(await Self.agent, forHTTPHeaderField: "User-Agent")
    let guardian = Guardian(door: self)
    let session = URLSession(configuration: .ephemeral, delegate: guardian, delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    do {
      let (data, response) = try await session.data(for: request)
      guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
      return (data, response, session.configuration.httpCookieStorage?.cookies(for: origin) ?? [])
    } catch let error as URLError where error.code == .cancelled && !Task.isCancelled {
      throw Problem.notTheSame(name)
    } catch let error as URLError where [.serverCertificateUntrusted, .serverCertificateHasUnknownRoot].contains(error.code) {
      throw Problem.unproven(name)
    } catch is URLError {
      throw Problem.unreachable(name)
    }
  }

  /// Nil when iOS decides as usual, because the home has a certificate everyone can check.
  func trusts(_ challenge: URLAuthenticationChallenge) -> Bool? {
    let space = challenge.protectionSpace
    guard let fingerprint, space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust
    else { return nil }
    return space.host == name && space.port == origin.port ?? 443 && Self.fingerprint(of: trust) == fingerprint
  }

  private static func fingerprint(of trust: SecTrust) -> String? {
    guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let own = chain.first else { return nil }
    return SHA256.hash(data: SecCertificateCopyData(own) as Data).map { String(format: "%02x", $0) }.joined()
  }
}

/// Keeps a request at the address and the certificate it was meant for.
private final class Guardian: NSObject, URLSessionTaskDelegate, Sendable {
  private let door: Door
  init(door: Door) { self.door = door }

  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async -> (
    URLSession.AuthChallengeDisposition, URLCredential?
  ) {
    switch door.trusts(challenge) {
    case nil: (.performDefaultHandling, nil)
    case true?: (.useCredential, challenge.protectionSpace.serverTrust.map { URLCredential(trust: $0) })
    case false?: (.cancelAuthenticationChallenge, nil)
    }
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest
  ) async -> URLRequest? {
    request.url?.origin == door.origin ? request : nil
  }
}
