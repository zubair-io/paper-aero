import Combine
import Foundation

@main struct PhoneFixture {
  static var model: Model!
  static var token: AnyCancellable?
  static func main() throws {
    guard let root = ProcessInfo.processInfo.environment["PAPER_HOME"],
      ProcessInfo.processInfo.environment["PAPER_TEST_ADDRESS"] == "127.0.0.1"
    else { exit(1) }
    model = Model()
    let demo = URL(fileURLWithPath: root).deletingLastPathComponent().appendingPathComponent(
      "Shared example")
    try FileManager.default.createDirectory(
      at: demo.appendingPathComponent("api"), withIntermediateDirectories: true)
    let other = demo.deletingLastPathComponent().appendingPathComponent("Private example")
    try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
    model.request(["op": "project", "path": other.path]) { privateResponse in
      let otherID = privateResponse["data"] as! String
      model.request(["op": "project", "path": demo.path]) { result in
        let id = result["data"] as! String
        try! model.share(id, "Shared example")
        model.remote(["op": "manager", "id": otherID]) { assert($0["error"] != nil) }
        model.remote(["op": "saveManager", "id": id]) { assert($0["error"] != nil) }
        model.remote(["op": "visualShot", "project": otherID]) { assert($0["error"] != nil) }
        model.remote(["op": "manager", "id": id]) { assert($0["data"] != nil) }
        model.remote(["op": "chat", "id": "test"]) {
          assert($0["error"] as? String == "Read-only connection")
        }
        model.remote(["op": "stop", "id": "test"]) { assert($0["error"] != nil) }
        model.remote(["op": "folder", "id": otherID]) { assert($0["error"] != nil) }
        model.remote(["op": "state"]) { response in
          let data = response["data"] as! Object
          assert((data["projects"] as! [Object]).count == 1)
          assert((data["endpoints"] as! [Object]).isEmpty)
        }
        token = model.$invitation.sink { code in
          if !code.isEmpty {
            let launch = Process()
            launch.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
            launch.arguments = [
              "simctl", "launch", "--terminate-running-process", CommandLine.arguments[1],
              "aero.paper.app",
            ]
            launch.environment = ProcessInfo.processInfo.environment.merging([
              "SIMCTL_CHILD_PAPER_FIXTURE": code
            ]) { _, new in new }
            try! launch.run()
          }
        }
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 13) {
      if model.connected {
        model.allowChat(true)
        assert(model.canChat)
        model.remote(["op": "restart", "id": "test"]) { assert($0["error"] != nil) }
        model.allowChat(false)
        assert(!model.canChat)
      }
      print("Simulator paired:", model.connected)
      exit(model.connected ? 0 : 1)
    }
    dispatchMain()
  }
}
