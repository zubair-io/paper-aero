import SwiftUI
import VisionKit

/// Which Paper Aero to open: one the phone knows, or another by its address or a code.
struct HomesView: View {
  @Environment(Homes.self) private var homes
  let ask: (Invitation) -> Void
  var close: (() -> Void)?
  @State private var address = ""
  @State private var isScanning = false
  @State private var addressProblem: String?
  @State private var problem: String?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 40) {
        Text("Paper Aero").font(Look.display).foregroundStyle(Look.ink)
        if !homes.known.isEmpty { list }
        byAddress
        byCode
      }
      .frame(maxWidth: 440, alignment: .leading)
      .padding(24)
      .padding(.top, 24)
      .frame(maxWidth: .infinity)
    }
    .background(Look.base)
    .overlay(alignment: .topTrailing) {
      if let close {
        Button(action: close) { Image(systemName: "xmark").frame(width: 44, height: 44) }
          .foregroundStyle(Look.ink)
          .padding(8)
          .accessibilityLabel("Close")
      }
    }
    .fullScreenCover(isPresented: $isScanning) {
      Scanner { text in
        isScanning = false
        read(text)
      } close: {
        isScanning = false
      }
    }
  }

  private var list: some View {
    VStack(spacing: 0) {
      ForEach(homes.known) { home in
        HStack {
          Button {
            homes.open(home)
            close?()
          } label: {
            VStack(alignment: .leading, spacing: 2) {
              Text(home.name).font(Look.heading).foregroundStyle(Look.ink)
              if home.id == homes.page?.home.id {
                Text("Open now").font(Look.callout).foregroundStyle(Look.quiet)
              }
            }
            .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
            .contentShape(.rect)
          }
          Menu {
            Button("Forget and sign out", role: .destructive) { Task { await homes.forget(home) } }
          } label: {
            Image(systemName: "ellipsis").frame(width: 44, height: 44)
          }
          .foregroundStyle(Look.quiet)
          .accessibilityLabel("More for \(home.name)")
        }
        Divider().overlay(Look.line)
      }
    }
  }

  private var byAddress: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(homes.known.isEmpty ? "Where is your Paper Aero?" : "Another one").font(Look.heading).foregroundStyle(Look.ink)
      TextField("aero.example.com", text: $address)
        .accessibilityLabel("Address")
        .font(Look.body)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .keyboardType(.URL)
        .submitLabel(.go)
        .onSubmit(openAddress)
        .padding(.horizontal, 16)
        .frame(minHeight: 52)
        .background(Look.raised, in: .rect(cornerRadius: 10))
      if let addressProblem { Text(addressProblem).font(Look.body).foregroundStyle(Look.ink) }
      Button("Continue", action: openAddress).buttonStyle(MainButton()).disabled(address.isEmpty)
    }
  }

  private var byCode: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Or with a code").font(Look.heading).foregroundStyle(Look.ink)
      Text("Open Paper Aero where you use it now, then Devices, and show the code.")
        .font(Look.body).foregroundStyle(Look.quiet)
      if let problem { Text(problem).font(Look.body).foregroundStyle(Look.ink) }
      if DataScannerViewController.isSupported {
        Button("Scan the code") { isScanning = true }.buttonStyle(MainButton())
      }
      HStack {
        Text("Or copy the link there").font(Look.callout).foregroundStyle(Look.quiet)
        Spacer()
        PasteButton(payloadType: String.self) { texts in
          Task { @MainActor in read(texts.first ?? "") }
        }
        .buttonBorderShape(.capsule)
        .tint(Look.accent)
      }
    }
  }

  private func openAddress() {
    guard let origin = URL.typed(address) else {
      addressProblem = "That isn’t an https address."
      return
    }
    addressProblem = nil
    close?()
    Task { await homes.connect(to: origin) }
  }

  private func read(_ text: String) {
    if let invitation = Invitation(text) {
      problem = nil
      ask(invitation)
    } else {
      problem = "That isn’t a code from Paper Aero."
    }
  }
}

private struct Scanner: View {
  let found: (String) -> Void
  let close: () -> Void

  var body: some View {
    ScannerView(found: found)
      .ignoresSafeArea()
      .overlay(alignment: .topTrailing) {
        Button(action: close) { Image(systemName: "xmark").frame(width: 44, height: 44) }
          .foregroundStyle(.white)
          .background(.black.opacity(0.5), in: .circle)
          .padding(16)
          .accessibilityLabel("Close")
      }
      .overlay {
        if !DataScannerViewController.isAvailable {
          Text("Paper Aero can’t use the camera. Allow it under Settings, Apps, Paper Aero, or paste the link.")
            .font(Look.body).foregroundStyle(.white).padding(24)
        }
      }
  }
}

private struct ScannerView: UIViewControllerRepresentable {
  let found: (String) -> Void

  func makeCoordinator() -> Coordinator { Coordinator(found) }

  func makeUIViewController(context: Context) -> DataScannerViewController {
    let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])])
    scanner.delegate = context.coordinator
    return scanner
  }

  func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
    if !scanner.isScanning { try? scanner.startScanning() }
  }

  @MainActor
  final class Coordinator: DataScannerViewControllerDelegate {
    private var found: ((String) -> Void)?
    init(_ found: @escaping (String) -> Void) { self.found = found }

    func dataScanner(
      _ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]
    ) {
      for case .barcode(let code) in items {
        guard let text = code.payloadStringValue else { continue }
        found?(text)
        found = nil
        return
      }
    }
  }
}
