import SwiftUI
import WebKit

#if os(macOS)
  typealias PlatformView = NSViewRepresentable
#else
  typealias PlatformView = UIViewRepresentable
#endif

final class Bridge: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
  let model: Model
  let index: URL
  init(_ model: Model, _ index: URL) {
    self.model = model
    self.index = index
  }
  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
    replyHandler: @escaping (Any?, String?) -> Void
  ) {
    guard message.frameInfo.isMainFrame,
      message.webView?.url?.standardizedFileURL == index.standardizedFileURL,
      let text = message.body as? String, let body = decode(Data(text.utf8))
    else {
      replyHandler(nil, "Invalid request")
      return
    }
    model.request(body) { reply in replyHandler(String(decoding: encode(reply), as: UTF8.self), nil)
    }
  }
  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    decisionHandler(
      action.targetFrame?.isMainFrame == true
        && action.request.url?.standardizedFileURL == index.standardizedFileURL ? .allow : .cancel)
  }
}
struct Workspace: PlatformView {
  let model: Model
  func makeCoordinator() -> Bridge {
    Bridge(
      model, Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web")!)
  }
  func make(_ context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let controller = config.userContentController
    controller.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "paper")
    #if os(iOS)
      controller.addUserScript(
        WKUserScript(
          source: "window.paperPhone=true", injectionTime: .atDocumentStart, forMainFrameOnly: true)
      )
    #endif
    let web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = context.coordinator
    model.event = { [weak web] type in
      web?.callAsyncJavaScript(
        "window.paperEvent?.(eventName)", arguments: ["eventName": type], in: nil, in: .page
      ) { _ in }
    }
    let url = context.coordinator.index
    web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    return web
  }
  #if os(macOS)
    func makeNSView(context: Context) -> WKWebView { make(context) }
    func updateNSView(_ view: WKWebView, context: Context) {}
  #else
    func makeUIView(context: Context) -> WKWebView { make(context) }
    func updateUIView(_ view: WKWebView, context: Context) {}
  #endif
}
@main struct PaperAeroApp: App {
  @StateObject private var model = Model()
  @State private var confirmChat = false
  @State private var usedFixture = false
  @State private var code = ""
  var body: some Scene {
    #if os(macOS)
      Window("Paper Aero", id: "main") {
        VStack(spacing: 0) {
          if !model.issue.isEmpty { Text(model.issue).padding() }
          if model.connected || !model.invitation.isEmpty {
            HStack {
              Text(
                model.connected
                  ? "Sharing \(model.projectName) · "
                    + (model.canChat ? "Chat enabled" : "Read only")
                  : "Share \(model.projectName) · One phone, five minutes to join")
              Spacer()
              if !model.invitation.isEmpty {
                Button("Copy pairing code") {
                  NSPasteboard.general.clearContents()
                  NSPasteboard.general.setString(model.invitation, forType: .string)
                }
              }
              if model.connected {
                Button(model.canChat ? "Disable chat" : "Allow chat") {
                  if model.canChat { model.allowChat(false) } else { confirmChat = true }
                }
                .alert("Allow this phone to send instructions?", isPresented: $confirmChat) {
                  Button("Cancel", role: .cancel) {}
                  Button("Allow chat") { model.allowChat(true) }
                } message: {
                  Text(
                    "The paired phone can continue sessions in this project, edit files through agents, and incur provider charges. Approvals remain on the Mac."
                  )
                }
              }
              Button("Stop sharing") { model.disconnect() }
            }.padding()
          }
          Workspace(model: model)
        }.frame(minWidth: 740, minHeight: 480).onDisappear { model.disconnect() }
      }.onChange(of: model.connected) { _, _ in confirmChat = false }.defaultSize(
        width: 1200, height: 800)
    #else
      WindowGroup {
        if model.connected {
          VStack(spacing: 0) {
            HStack {
              Text(model.canChat ? "Paper Aero · Chat enabled" : "Paper Aero · Read only")
              Spacer()
              Button("Disconnect") { model.disconnect() }.tint(.primary)
            }.padding(.horizontal).frame(minHeight: 44)
            Workspace(model: model)
          }
        } else {
          VStack(alignment: .leading, spacing: 24) {
            Image(systemName: "paperplane").font(.largeTitle)
            Text("Connect to Mac").font(.largeTitle.weight(.light))
            Text(
              "On the same Wi-Fi, open a project in Paper Aero on your Mac. Choose View on iPhone, then Copy pairing code."
            )
            SecureField("Pairing code", text: $code).textFieldStyle(.roundedBorder)
              .autocorrectionDisabled()
            Button("Connect") {
              model.join(code)
              code = ""
            }.buttonStyle(.borderedProminent).tint(.primary).foregroundStyle(
              Color(.systemBackground)
            ).disabled(code.isEmpty)
            if !model.issue.isEmpty { Text(model.issue) }
          }.padding(28).frame(maxWidth: 540)
            #if targetEnvironment(simulator) && DEBUG
              .onAppear {
                if let fixture = ProcessInfo.processInfo.environment["PAPER_FIXTURE"],
                  fixture.hasPrefix("127.0.0.1:"), !usedFixture
                {
                  usedFixture = true
                  model.join(fixture)
                }
              }
            #endif
        }
      }
    #endif
  }
}
