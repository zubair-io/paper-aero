import SwiftUI

/// The open home, full screen, and what to do when it can't be shown.
struct HomeView: View {
  @Environment(\.scenePhase) private var phase
  let page: Page
  let choose: () -> Void

  var body: some View {
    VStack(spacing: 0) {
      if page.isElsewhere && page.state == .shown {
        HStack {
          Button("Back to Chat") { page.backToChat() }.buttonStyle(PlainButton())
          Spacer()
        }
        .padding(.horizontal, 20)
      }
      ZStack {
        // Its frame ends above the keyboard, so the page's box to type in does too.
        PageView(page: page)
          .ignoresSafeArea(.container, edges: page.isElsewhere ? .bottom : .all)
          .opacity(isShown ? 1 : 0)
          .accessibilityHidden(!isShown)
        if page.needsSignIn {
          SignInView(home: page.home, signedIn: page.backToChat, choose: choose)
        } else {
          switch page.state {
          case .shown: EmptyView()
          case .opening: ProgressView().accessibilityLabel("Opening Paper Aero")
          case .unreachable:
            Trouble(
              title: "I can’t reach \(page.home.name)", words: unreachable, again: page.load, choose: choose)
          case .notTheSame:
            Trouble(
              title: "This isn’t the same computer",
              words: "Something else answers at \(page.home.name). If you set Paper Aero up again there, connect with a new code.",
              again: page.load, choose: choose)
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

  private var isShown: Bool { page.state == .shown && !page.needsSignIn }

  private var unreachable: String {
    page.home.kind == .justMaple
      ? "Check your connection, then try again."
      : "Is the computer awake, and is this phone on the same network? iOS also has to allow Paper Aero to use your local network, under Settings, Apps, Paper Aero."
  }
}

private struct Trouble: View {
  let title: String
  let words: String
  let again: () -> Void
  let choose: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(title).font(Look.display).foregroundStyle(Look.ink)
        // A long name goes on to the next line instead of ending in dots.
        .fixedSize(horizontal: false, vertical: true)
      Text(words).font(Look.body).foregroundStyle(Look.quiet)
      Button("Try again", action: again).buttonStyle(MainButton()).padding(.top, 8)
      Button("Open another", action: choose).buttonStyle(PlainButton())
    }
    .frame(maxWidth: 440)
    .padding(24)
  }
}

struct SignInView: View {
  let home: Home
  let signedIn: () -> Void
  let choose: () -> Void
  @State private var signIn = SignIn()
  @State private var isBusy = false
  @State private var problem: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("Sign in").font(Look.display).foregroundStyle(Look.ink)
      Text("Use your passkey for \(home.name), then approve this phone.").font(Look.body).foregroundStyle(Look.quiet)
      if let problem { Text(problem).font(Look.body).foregroundStyle(Look.ink) }
      Button("Sign in to Just Maple") {
        Task {
          isBusy = true
          problem = nil
          do {
            if try await signIn.signIn(to: home) { signedIn() }
          } catch {
            problem = error.localizedDescription
          }
          isBusy = false
        }
      }
      .buttonStyle(MainButton())
      .disabled(isBusy)
      .padding(.top, 8)
      Button("Open another", action: choose).buttonStyle(PlainButton())
    }
    .frame(maxWidth: 440)
    .padding(24)
  }
}
