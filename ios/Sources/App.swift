import SwiftUI

@main
struct PaperAeroApp: App {
  @State private var homes = Homes()

  var body: some Scene {
    WindowGroup {
      RootView().environment(homes).tint(Look.accentText)
    }
  }
}

struct RootView: View {
  @Environment(Homes.self) private var homes
  @State private var isChoosing = false
  @State private var asked: Invitation?
  /// The address to connect to as soon as the list is gone.
  @State private var next: URL?
  @State private var isUnknown = false

  var body: some View {
    ZStack {
      Look.base.ignoresSafeArea()
      Group {
        if let page = homes.page {
          HomeView(page: page) { isChoosing = true }.id(ObjectIdentifier(page))
        } else if homes.last == nil {
          HomesView(ask: { asked = $0 }, connect: connect)
        }
      }
      .accessibilityHidden(homes.connecting != nil)
      if let name = homes.connecting {
        Look.base.ignoresSafeArea()
        ProgressView("Connecting to \(name)").font(Look.body).foregroundStyle(Look.quiet)
      }
    }
    // The home's page to let this phone in would close together with the list, so it waits for that.
    .sheet(isPresented: $isChoosing, onDismiss: {
      if let next { connect(next) }
      next = nil
    }) {
      HomesView(ask: { invitation in
        isChoosing = false
        asked = invitation
      }, connect: { origin in
        next = origin
        isChoosing = false
      }, close: { isChoosing = false })
    }
    .onAppear(perform: homes.openLast)
    .onOpenURL { url in
      if AppLink(url) != nil {
        isChoosing = homes.page != nil
      } else if let invitation = Invitation(url.absoluteString) {
        isChoosing = false
        asked = invitation
      } else {
        isUnknown = true
      }
    }
    // Any page or message can open such a link, so the person says yes to the address first.
    .alert("Connect to \(asked?.name ?? "")?", isPresented: isPresent($asked), presenting: asked) { invitation in
      Button("Connect") { Task { await homes.accept(invitation) } }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("Only do this with a code you just made on your own computer.")
    }
    .alert("That code isn’t from Paper Aero.", isPresented: $isUnknown) { Button("OK") {} }
    .alert(
      homes.problem?.title ?? "",
      isPresented: Binding { homes.problem != nil } set: { if !$0 { homes.problem = nil } },
      presenting: homes.problem
    ) { _ in
      Button("OK") {}
    } message: { problem in
      Text(problem.localizedDescription)
    }
  }

  private func connect(_ origin: URL) {
    Task { await homes.connect(to: origin) }
  }

  private func isPresent<Value>(_ value: Binding<Value?>) -> Binding<Bool> {
    Binding { value.wrappedValue != nil } set: { if !$0 { value.wrappedValue = nil } }
  }
}
