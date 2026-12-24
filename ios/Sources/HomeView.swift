import SwiftUI

/// The open home, full screen, and what to do when it can't be shown.
struct HomeView: View {
  @Environment(Homes.self) private var homes
  @Environment(\.scenePhase) private var phase
  let page: Page
  let choose: () -> Void

  var body: some View {
    VStack(spacing: 0) {
      if page.isElsewhere && page.state == .shown {
        HStack {
          Button("Back to Chat", action: page.load).buttonStyle(PlainButton())
          Spacer()
        }
        .padding(.horizontal, 20)
      }
      ZStack {
        // Its frame ends above the keyboard, so the page's box to type in does too.
        PageView(page: page)
          .ignoresSafeArea(.container, edges: page.isElsewhere ? .bottom : .all)
          .opacity(isShown || probe == "steady" ? 1 : 0)
          .accessibilityHidden(!isShown && probe != "steady")
        if page.isSignedOut {
          Trouble(
            title: "You’re signed out", words: "Connect this phone to \(page.home.name) again.",
            action: "Connect", again: connect, choose: choose)
        } else {
          switch page.state {
          case .shown: EmptyView()
          case .opening: if probe != "steady" { ProgressView().accessibilityLabel("Opening Paper Aero") }
          case .unreachable: trouble(.unreachable(page.home.name))
          case .notTheSame: trouble(.notTheSame(page.home.name))
          }
        }
      }
    }
    .onAppear {
      page.showHomes = choose
      page.load()
    }
    .onChange(of: phase) { _, phase in
      if phase == .active && page.state == .unreachable { page.load() }
    }
  }

  private var isShown: Bool { page.state == .shown && !page.isSignedOut }

  private func trouble(_ problem: Problem) -> Trouble {
    Trouble(title: problem.title, words: problem.localizedDescription, action: "Try again", again: page.load, choose: choose)
  }

  /// A home that only lets phones in with a code gets one from the list.
  private func connect() {
    if page.home.places.connect == nil {
      choose()
    } else {
      Task { await homes.connect(to: page.home.origin) }
    }
  }
}

private struct Trouble: View {
  let title: String
  let words: String
  let action: String
  let again: () -> Void
  let choose: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(title).font(Look.display).foregroundStyle(Look.ink)
        // A long name goes on to the next line instead of ending in dots.
        .fixedSize(horizontal: false, vertical: true)
      Text(words).font(Look.body).foregroundStyle(Look.quiet)
      Button(action, action: again).buttonStyle(MainButton()).padding(.top, 8)
      Button("Open another", action: choose).buttonStyle(PlainButton())
    }
    .frame(maxWidth: 440)
    .padding(24)
  }
}
