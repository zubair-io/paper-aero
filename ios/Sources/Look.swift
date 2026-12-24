import SwiftUI
import UIKit

/// The few colours and sizes of Transit that these screens need. The rest is on the pages.
enum Look {
  static let base = Color("Base")
  static let raised = color(dark: 0x262524, light: 0xf6f6f6)
  static let ink = color(dark: 0xf2efe9, light: 0x141414)
  static let quiet = ink.opacity(0.76)
  static let line = color(dark: 0x39342f, light: 0xd2d2d2)
  static let accent = color(dark: 0x5b7ff0, light: 0x3d63dd)
  static let accentText = color(dark: 0x86a2ff, light: 0x2f55cf)

  static let display = Font.custom("Lato-Light", size: 40, relativeTo: .largeTitle)
  static let heading = Font.custom("Lato-Regular", size: 20, relativeTo: .title3)
  static let body = Font.custom("Lato-Regular", size: 17, relativeTo: .body)
  static let callout = Font.custom("Lato-Regular", size: 15, relativeTo: .callout)
  static let button = Font.custom("Lato-Bold", size: 16, relativeTo: .body)

  private static func color(dark: UInt32, light: UInt32) -> Color {
    Color(UIColor { $0.userInterfaceStyle == .light ? UIColor(light) : UIColor(dark) })
  }
}

extension UIColor {
  fileprivate convenience init(_ hex: UInt32) {
    func part(_ shift: UInt32) -> CGFloat { CGFloat(hex >> shift & 0xff) / 255 }
    self.init(red: part(16), green: part(8), blue: part(0), alpha: 1)
  }
}

struct MainButton: ButtonStyle {
  @Environment(\.isEnabled) private var isEnabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(Look.button)
      .frame(maxWidth: .infinity, minHeight: 52)
      .foregroundStyle(.white)
      .background(Look.accent, in: .rect(cornerRadius: 10))
      .opacity(!isEnabled ? 0.5 : configuration.isPressed ? 0.8 : 1)
  }
}

struct PlainButton: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(Look.button)
      .frame(minHeight: 44)
      .foregroundStyle(Look.accentText)
      .contentShape(.rect)
      .opacity(configuration.isPressed ? 0.6 : 1)
  }
}
