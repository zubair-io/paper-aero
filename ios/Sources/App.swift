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
  @State private var problem: String?

  var body: some View {
    ZStack {
      Look.base.ignoresSafeArea()
      if let page = homes.page {
        HomeView(page: page) { isChoosing = true }.id(ObjectIdentifier(page))
      } else {
        HomesView(ask: { asked = $0 })
      }
    }
    .sheet(isPresented: $isChoosing) {
      HomesView(ask: { invitation in
        isChoosing = false
        asked = invitation
      }, close: { isChoosing = false })
    }
    .onOpenURL { url in
      if AppLink.isHomes(url) {
        isChoosing = homes.page != nil
      } else if let invitation = Invitation(url.absoluteString) {
        isChoosing = false
        asked = invitation
      } else {
        problem = "That code isn’t from Paper Aero."
      }
    }
    // Any page or message can open such a link, so the person says yes to the address first.
    .alert("Connect to \(asked?.home.name ?? "")?", isPresented: isPresent($asked), presenting: asked) { invitation in
      Button("Connect") { homes.accept(invitation) }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("Only do this with a code you just made on your own computer.")
    }
    .alert(problem ?? "", isPresented: isPresent($problem)) { Button("OK") {} }
  }

  private func isPresent<Value>(_ value: Binding<Value?>) -> Binding<Bool> {
    Binding { value.wrappedValue != nil } set: { if !$0 { value.wrappedValue = nil } }
  }
}
