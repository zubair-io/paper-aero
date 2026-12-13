import Foundation
import Network
import Security

// One random, ephemeral pairing key per invitation. No HTTP service or provider credentials.
func parameters(_ secret: Data) -> NWParameters {
  let tls = NWProtocolTLS.Options()
  let options = tls.securityProtocolOptions
  let key = secret.withUnsafeBytes { DispatchData(bytes: $0) }
  let identity = Data("paper.aero.v1".utf8).withUnsafeBytes { DispatchData(bytes: $0) }
  sec_protocol_options_add_pre_shared_key(
    options, key as __DispatchData, identity as __DispatchData)
  sec_protocol_options_append_tls_ciphersuite(
    options, tls_ciphersuite_t(rawValue: TLS_PSK_WITH_AES_128_GCM_SHA256)!)
  sec_protocol_options_set_min_tls_protocol_version(options, .TLSv12)
  sec_protocol_options_set_max_tls_protocol_version(options, .TLSv12)
  let p = NWParameters(tls: tls)
  p.prohibitedInterfaceTypes = [.cellular]
  return p
}
typealias Object = [String: Any]
func encode(_ o: Object) -> Data { (try? JSONSerialization.data(withJSONObject: o)) ?? Data() }
func decode(_ d: Data) -> Object? { (try? JSONSerialization.jsonObject(with: d)) as? Object }
final class Channel {
  let connection: NWConnection
  var received: ((Object) -> Void)?
  var closed: (() -> Void)?
  var ready: (() -> Void)?
  init(_ connection: NWConnection) { self.connection = connection }
  func start() {
    connection.stateUpdateHandler = { [weak self] state in
      guard let self else { return }
      switch state {
      case .ready:
        self.ready?()
        self.read(4, header: true)
      case .failed, .cancelled, .waiting: self.close()
      default: break
      }
    }
    connection.start(queue: .main)
  }
  func close() {
    let callback = closed
    closed = nil
    received = nil
    ready = nil
    connection.stateUpdateHandler = nil
    connection.cancel()
    callback?()
  }
  func read(_ count: Int, header: Bool) {
    guard count > 0 && count <= 16 * 1024 * 1024 else {
      close()
      return
    }
    connection.receive(minimumIncompleteLength: count, maximumLength: count) {
      [weak self] data, _, _, error in
      guard let self else { return }
      guard let data, data.count == count, error == nil else {
        self.close()
        return
      }
      if header {
        self.read(data.reduce(0) { ($0 << 8) | Int($1) }, header: false)
      } else if let msg = decode(data) {
        self.received?(msg)
        self.read(4, header: true)
      } else {
        self.close()
      }
    }
  }
  func send(_ msg: Object) {
    let body = encode(msg)
    guard body.count <= 16 * 1024 * 1024 else {
      close()
      return
    }
    var n = UInt32(body.count).bigEndian
    let header = withUnsafeBytes(of: &n) { Data($0) }
    connection.send(
      content: header + body,
      completion: .contentProcessed { [weak self] error in if error != nil { self?.close() } })
  }
}
