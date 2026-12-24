import CryptoKit
import Observation
import SwiftUI
import UIKit
import WebKit

/// The web view that shows a home, and the rules for what it may open.
@MainActor @Observable
final class Page: NSObject {
  enum State: Equatable {
    case opening
    case shown
    case unreachable
    /// Something answers there, with another certificate than the one this phone was let in with.
    case notTheSame
  }

  private(set) var state = State.opening
  /// Just Maple sent the page to its sign-in, which can't use a passkey in here.
  private(set) var needsSignIn = false
  /// Just Maple's settings opened in here, without a way back of their own.
  private(set) var isElsewhere = false
  let home: Home
  @ObservationIgnored let web: WKWebView
  @ObservationIgnored var showHomes: () -> Void = {}
  @ObservationIgnored private var address: NSKeyValueObservation?
  /// What to load next. An invitation's page works once, so after that it's the home itself.
  @ObservationIgnored private var target: URL

  init(_ home: Home, first: URL? = nil) {
    self.home = home
    target = first ?? home.start
    let configuration = WKWebViewConfiguration()
    configuration.applicationNameForUserAgent = home.userAgent
    configuration.allowsInlineMediaPlayback = true
    // Talk reads answers aloud after a pause, long after the tap that started it.
    configuration.mediaTypesRequiringUserActionForPlayback = []
    configuration.defaultWebpagePreferences.preferredContentMode = .mobile
    web = PageWebView(frame: .zero, configuration: configuration)
    super.init()
    web.navigationDelegate = self
    web.uiDelegate = self
    web.isOpaque = false
    web.backgroundColor = .clear
    web.scrollView.backgroundColor = .clear
    web.scrollView.contentInsetAdjustmentBehavior = .never
    web.scrollView.bounces = false
    web.allowsLinkPreview = false
    #if DEBUG
      web.isInspectable = true
    #endif
    address = web.observe(\.url) { [weak self] _, _ in
      Task { @MainActor in self?.moved() }
    }
  }

  func load() {
    state = .opening
    needsSignIn = false
    web.load(URLRequest(url: target, timeoutInterval: 15))
  }

  func backToChat() {
    target = home.start
    load()
  }

  private func moved() {
    guard home.kind == .justMaple, let url = web.url, url.origin == home.origin else { return }
    let path = url.path()
    needsSignIn = path == "/sign-in" || path.hasPrefix("/sign-in/")
    isElsewhere = !needsSignIn && path != "/" && path != "/chat" && !path.hasPrefix("/chat/")
  }

  private func failed(_ error: any Error) {
    let error = error as NSError
    let isOurs = error.domain == "WebKitErrorDomain" && error.code == 102
    if isOurs || state == .notTheSame { return }
    if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
    state = .unreachable
  }

  private func openOutside(_ url: URL) {
    guard ["https", "http", "mailto"].contains(url.scheme?.lowercased()) else { return }
    UIApplication.shared.open(url)
  }

  nonisolated static func fingerprint(of trust: SecTrust) -> String? {
    guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let own = chain.first else {
      return nil
    }
    return SHA256.hash(data: SecCertificateCopyData(own) as Data).map { String(format: "%02x", $0) }.joined()
  }
}

extension Page: WKNavigationDelegate {
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
    guard let url = action.request.url else { return .cancel }
    if AppLink.isHomes(url) {
      showHomes()
      return .cancel
    }
    if url.origin == home.origin { return .allow }
    if let frame = action.targetFrame, !frame.isMainFrame { return url.scheme == "about" ? .allow : .cancel }
    if action.navigationType == .linkActivated { openOutside(url) }
    return .cancel
  }

  func webView(_ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (
    URLSession.AuthChallengeDisposition, URLCredential?
  ) {
    let space = challenge.protectionSpace
    guard let expected = home.fingerprint, space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      let trust = space.serverTrust
    else { return (.performDefaultHandling, nil) }
    guard space.host == home.name, space.port == home.origin.port ?? 443, Self.fingerprint(of: trust) == expected
    else {
      state = .notTheSame
      return (.cancelAuthenticationChallenge, nil)
    }
    return (.useCredential, URLCredential(trust: trust))
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    state = .shown
    target = home.start
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
    failed(error)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
    failed(error)
  }

  /// iOS takes the page's memory back while the app waits in the background.
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    load()
  }
}

extension Page: WKUIDelegate {
  /// Links in an answer open in a new window, which here is Safari.
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = action.request.url, url.origin != home.origin { openOutside(url) }
    return nil
  }

  /// iOS still asks the person the first time. This leaves out being asked again on every visit.
  func webView(
    _ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy frame: WKFrameInfo,
    type: WKMediaCaptureType
  ) async -> WKPermissionDecision {
    let isHome = origin.protocol == "https" && origin.host == home.name && (origin.port == 0 ? 443 : origin.port) == home.origin.port ?? 443
    return isHome && type == .microphone ? .grant : .deny
  }
}

/// Leaves out the bar with arrows that iOS puts between a page and the keyboard, so the box to type in is
/// right above the keys. That bar could also close the keyboard, so here a tap beside the box does.
private final class PageWebView: WKWebView, UIGestureRecognizerDelegate {
  override var inputAccessoryView: UIView? { nil }

  override init(frame: CGRect, configuration: WKWebViewConfiguration) {
    super.init(frame: frame, configuration: configuration)
    let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
    tap.cancelsTouchesInView = false
    tap.delegate = self
    addGestureRecognizer(tap)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }

  @objc private func tapped(_ tap: UITapGestureRecognizer) {
    let point = tap.location(in: self)
    let blur = "const at = document.elementFromPoint(x, y); if (!at?.closest('form, input, textarea, button, a, label, [contenteditable]')) document.activeElement?.blur()"
    callAsyncJavaScript(blur, arguments: ["x": point.x, "y": point.y], in: nil, in: .defaultClient)
  }

  func gestureRecognizer(_ own: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}

struct PageView: UIViewRepresentable {
  let page: Page
  func makeUIView(context: Context) -> WKWebView { page.web }
  func updateUIView(_ view: WKWebView, context: Context) {}
}
