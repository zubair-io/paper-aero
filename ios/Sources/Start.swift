import SwiftUI

@main
enum Start {
  @MainActor
  static func main() {
    #if GPUI
      if GPUIChat.isOn { return GPUIChat.open() }
    #endif
    PaperAeroApp.main()
  }
}

#if GPUI
  /// The desktop app's Chat, linked in by gpui.sh. It starts UIKit itself, so it can only take the place of the whole
  /// app, and a change of the switch counts the next time the app starts.
  @MainActor
  enum GPUIChat {
    static var isOn: Bool {
      let kept = UserDefaults.standard
      let isOn = kept.bool(forKey: "gpuiChat")
      if isOn != kept.bool(forKey: "openedGPUIChat") {
        kept.set(isOn, forKey: "openedGPUIChat")
        forgetWindows()
      }
      return isOn
    }

    static func open() { paperAeroGPUI() }

    /// UIKit brings a window back with the class that ran it last time, which the other app doesn't have.
    private static func forgetWindows() {
      guard let library = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first,
        let name = Bundle.main.bundleIdentifier
      else { return }
      try? FileManager.default.removeItem(at: library.appending(path: "Saved Application State/\(name).savedState"))
    }
  }

  @_silgen_name("paper_aero_gpui")
  private func paperAeroGPUI()
#endif
