import Foundation
import Network

@main struct ChannelTest {
  static var local: Channel?
  static var remote: Channel?
  static var listener: NWListener?
  static func main() throws {
    let secret = Data(repeating: 42, count: 32)
    let l = try NWListener(using: parameters(secret))
    listener = l
    l.newConnectionHandler = { c in
      let p = Channel(c)
      remote = p
      p.received = { msg in p.send(msg) }
      p.closed = { print("server closed") }
      p.start()
    }
    l.stateUpdateHandler = { s in
      print(s)
      if case .ready = s {
        let p = Channel(NWConnection(host: "127.0.0.1", port: l.port!, using: parameters(secret)))
        local = p
        p.ready = {
          print("client ready")
          p.send(["test": 123])
        }
        p.received = { msg in
          if msg["test"] as? Int == 123 {
            print("round trip passed")
            exit(0)
          }
        }
        p.closed = {
          print("client closed")
          exit(1)
        }
        p.start()
      }
    }
    l.start(queue: .main)
    DispatchQueue.main.asyncAfter(deadline: .now() + 6) { exit(2) }
    dispatchMain()
  }
}
