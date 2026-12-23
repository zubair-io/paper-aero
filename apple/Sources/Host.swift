#if os(macOS)
  import Foundation
  import Network
  import CryptoKit

  final class RustHost {
    private let process = Process()
    private let input = Pipe(), output = Pipe()
    private var callbacks: [String: (Object) -> Void] = [:]
    var onEvent: ((String) -> Void)?
    var failed: ((String) -> Void)?
    func start() throws {
      guard let url = Bundle.main.url(forAuxiliaryExecutable: "paperaerod") else {
        throw CocoaError(.fileNoSuchFile)
      }
      process.executableURL = url
      process.arguments = ["--stdio"]
      var env = ProcessInfo.processInfo.environment
      // Standalone preview builds never acquire the installed app's daemon lock.
      if Bundle.main.bundleIdentifier == "aero.paper.preview", env["PAPER_HOME"] == nil {
        env["PAPER_HOME"] = NSHomeDirectory() + "/.paperaero-preview"
      }
      if Bundle.main.bundleIdentifier == "aero.paper.autonomy", env["PAPER_HOME"] == nil {
        env["PAPER_HOME"] = NSHomeDirectory() + "/.paperaero-autonomy"
      }
      env["PATH"] = "\(NSHomeDirectory())/.local/bin:\(NSHomeDirectory())/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
      process.environment = env
      process.standardInput = input
      process.standardOutput = output
      try process.run()
      let file = output.fileHandleForReading
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        var buffer = Data()
        while true {
          let bytes = file.availableData
          if bytes.isEmpty { break }
          buffer.append(bytes)
          while let end = buffer.firstIndex(of: 10) {
            let line = Data(buffer[..<end])
            buffer.removeSubrange(...end)
            DispatchQueue.main.async { [weak self] in self?.consume(line) }
          }
        }
        DispatchQueue.main.async { [weak self] in
          self?.failed?(
            "Rust stopped. Close any running Paper Aero browser daemon and reopen the app.")
          self?.callbacks.values.forEach { $0(["error": "Rust disconnected"]) }
          self?.callbacks.removeAll()
        }
      }
    }
    private func consume(_ data: Data) {
      guard let msg = decode(data) else { return }
      if let event = msg["event"] as? String {
        onEvent?(event)
      } else if let id = msg["id"] as? String {
        callbacks.removeValue(forKey: id)?(msg)
      }
    }
    func request(_ body: Object, completion: @escaping (Object) -> Void) {
      let id = UUID().uuidString
      callbacks[id] = completion
      do {
        try input.fileHandleForWriting.write(
          contentsOf: encode(["id": id, "body": body]) + Data([10]))
      } catch { callbacks.removeValue(forKey: id)?(["error": "Rust unavailable"]) }
    }
    func stop() { try? input.fileHandleForWriting.close() }
  }
  func invitationKey() -> Data {
    let key = SymmetricKey(size: .bits256)
    return key.withUnsafeBytes { Data($0) }
  }
  func localAddress() -> String {
    if let override = ProcessInfo.processInfo.environment["PAPER_TEST_ADDRESS"] { return override }
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let head = list else { return "localhost" }
    defer { freeifaddrs(head) }
    var candidates = [String]()
    for p in sequence(first: head, next: { $0.pointee.ifa_next }) {
      let item = p.pointee
      guard let addr = item.ifa_addr, addr.pointee.sa_family == AF_INET,
        String(cString: item.ifa_name).hasPrefix("en")
      else { continue }
      var name = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      if getnameinfo(
        addr, socklen_t(addr.pointee.sa_len), &name, socklen_t(name.count), nil, 0, NI_NUMERICHOST)
        == 0
      {
        candidates.append(String(cString: name))
      }
    }
    return candidates.first ?? "localhost"
  }
#endif
