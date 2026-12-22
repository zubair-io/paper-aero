import Foundation
import Network
import SwiftUI

final class Model: ObservableObject {
  @Published var issue = ""
  @Published var invitation = ""
  @Published var connected = false
  @Published private(set) var canChat = false
  @Published var projectName = ""
  var event: ((String) -> Void)?
  var channel: Channel?
  #if os(macOS)
    let host = RustHost()
    var listener: NWListener?
    var project = ""
    var pending: [Channel] = []
    init() {
      host.onEvent = { [weak self] type in
        self?.event?(type)
        self?.channel?.send(["event": type])
      }
      host.failed = { [weak self] message in self?.issue = message }
      do { try host.start() } catch { issue = error.localizedDescription }
    }
    func share(_ id: String, _ name: String) throws {
      disconnect()
      let key = invitationKey()
      project = id
      projectName = name
      let service = try NWListener(using: parameters(key))
      listener = service
      service.stateUpdateHandler = { [weak self, weak service] state in
        guard let self, let service, self.listener === service else { return }
        switch state {
        case .ready:
          guard let port = service.port else { return }
          self.invitation = "\(localAddress()):\(port.rawValue):\(key.base64EncodedString())"
        case .failed:
          self.disconnect()
          self.issue = "Unable to share on this network."
        default: break
        }
      }
      service.newConnectionHandler = { [weak self, weak service] connection in
        guard let self, self.listener === service, self.channel == nil, self.pending.count < 4
        else {
          connection.cancel()
          return
        }
        let peer = Channel(connection)
        self.pending.append(peer)
        peer.closed = { [weak self, weak peer] in self?.pending.removeAll { $0 === peer } }
        peer.ready = { [weak self, weak peer] in
          guard let self, let peer, self.listener === service, self.channel == nil else {
            peer?.close()
            return
          }
          self.channel = peer
          self.connected = true
          self.invitation = ""
          self.listener?.cancel()
          self.listener = nil
          let others = self.pending.filter { $0 !== peer }
          self.pending = []
          others.forEach { $0.close() }
          peer.closed = { [weak self] in self?.disconnect() }
          peer.received = { [weak self, weak peer] msg in
            guard let self, let peer, self.channel === peer, let request = msg["body"] as? Object,
              let id = msg["id"] as? String
            else { return }
            self.remote(request) { [weak peer] reply in
              var r = reply
              r["id"] = id
              peer?.send(r)
            }
          }
        }
        peer.start()
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self, weak peer] in
          if self?.channel !== peer { peer?.close() }
        }
      }
      service.start(queue: .main)
      DispatchQueue.main.asyncAfter(deadline: .now() + 300) { [weak self, weak service] in
        if let service, self?.listener === service { self?.disconnect() }
      }
    }
    func allowChat(_ enabled: Bool) {
      guard connected, let channel else { return }
      canChat = enabled
      channel.send(["event": "update"])
    }
    func remote(_ body: Object, _ reply: @escaping (Object) -> Void) {
      let scope = project
      guard !scope.isEmpty else {
        reply(["error": "Disconnected"])
        return
      }
      switch body["op"] as? String {
      case "chat" where canChat && connected:
        // Rebuild this request instead of accepting remote provider or project overrides.
        host.request(
          [
            "op": "chat", "project": scope, "id": body["id"] as? String ?? "",
            "endpoint": body["endpoint"] as? String ?? "",
            "currentModel": body["currentModel"] as? String ?? "",
            "text": body["text"] as? String ?? "",
          ], completion: reply)
      case "state":
        host.request(["op": "state", "id": body["id"] as? String ?? ""]) { response in
          guard let data = response["data"] as? Object,
            let p = (data["projects"] as? [Object])?.first(where: { $0["id"] as? String == scope })
          else {
            reply(["error": "Project unavailable"])
            return
          }
          let sessions = (data["sessions"] as? [Object] ?? []).filter {
            $0["project_id"] as? String == scope
          }
          let ids = Set(sessions.compactMap { $0["id"] as? String })
          func rows(_ name: String) -> [Object] {
            (data[name] as? [Object] ?? []).filter {
              ids.contains($0["session_id"] as? String ?? "")
            }
          }
          let output: Object = [
            "projects": [
              [
                "id": scope, "name": p["name"] as? String ?? "Project",
                "root_path": "Shared project",
              ]
            ], "endpoints": [], "sessions": sessions, "messages": rows("messages"),
            "audit": rows("audit"), "canChat": self.canChat,
          ]
          reply(["data": output])
        }
      case "manager" where body["id"] as? String == scope:
        host.request(["op":"manager", "id":scope], completion:reply)
      case "goalGraph" where body["project"] as? String == scope:
        // Read only, and the daemon checks the goal belongs to this project.
        host.request(["op": "goalGraph", "project": scope, "id": body["id"] as? String ?? ""],
                     completion: reply)
      case "workList" where body["id"] as? String == scope:
        host.request(["op": "workList", "id": scope], completion: reply)
      case "homeFeed" where body["id"] as? String == scope:
        // Read only: the main conversation of this project.
        host.request(["op": "homeFeed", "id": scope], completion: reply)
      case "workAsk" where canChat && connected && body["id"] as? String == scope:
        // Phone questions use local status only. Never forward a provider override.
        var question: Object = ["op": "workAsk", "id": scope, "text": body["text"] as? String ?? ""]
        if let work = body["work"] as? Int { question["work"] = work }
        host.request(question, completion: reply)
      case "homeSay" where canChat && connected && body["id"] as? String == scope:
        // A note in the main conversation. It starts nothing by itself.
        host.request(["op": "homeSay", "id": scope, "text": body["text"] as? String ?? ""],
                     completion: reply)
      case "visualShot" where body["project"] as? String == scope:
        host.request(["op":"visualShot", "project":scope, "id":body["id"] as? String ?? "",
                      "size":body["size"] as? String ?? ""], completion:reply)
      case "spend" where body["id"] as? String == scope:
        host.request(["op": "spend", "id": scope, "days": body["days"] as? Int ?? 30]) { response in
          guard let data = response["data"] as? Object else {
            reply(["error": "Usage unavailable"])
            return
          }
          // Only this project's measured responses. Never share the account rate table.
          reply(["data": ["rows": data["rows"] as? [Object] ?? [], "rates": []]])
        }
      case "folder" where body["id"] as? String == scope:
        host.request(
          ["op": "folder", "id": scope, "cwd": body["cwd"] as? String ?? ""], completion: reply)
      case "host": host.request(["op": "host"], completion: reply)
      default: reply(["error": "Read-only connection"])
      }
    }
    func request(_ body: Object, reply: @escaping (Object) -> Void) {
      if body["op"] as? String == "pickFolders" {
        DispatchQueue.main.async {
          reply(["data": chooseFolders(multiple: body["multiple"] as? Bool == true)])
        }
      } else if body["op"] as? String == "share", let id = body["id"] as? String {
        do {
          try share(id, body["name"] as? String ?? "Project")
          reply(["data": true])
        } catch { reply(["error": error.localizedDescription]) }
      } else {
        host.request(body, completion: reply)
      }
    }
  #else
    var callbacks: [String: (Object) -> Void] = [:]
    func join(_ code: String) {
      disconnect()
      issue = ""
      let parts = code.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: ":")
      guard parts.count == 3, let address = IPv4Address(parts[0]),
        let port = NWEndpoint.Port(parts[1]), let key = Data(base64Encoded: parts[2]),
        key.count == 32
      else {
        issue = "Paste the full code from your Mac."
        return
      }
      let peer = Channel(NWConnection(host: .ipv4(address), port: port, using: parameters(key)))
      channel = peer
      peer.ready = { [weak self] in self?.connected = true }
      peer.received = { [weak self] msg in
        if let e = msg["event"] as? String {
          self?.event?(e)
        } else if let id = msg["id"] as? String {
          if let data = msg["data"] as? Object, let enabled = data["canChat"] as? Bool,
            self?.canChat != enabled
          {
            self?.canChat = enabled
          }
          self?.callbacks.removeValue(forKey: id)?(msg)
        }
      }
      peer.closed = { [weak self] in
        self?.disconnect()
        self?.issue = "Connection ended. Get a new code from your Mac."
      }
      peer.start()
      DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self, weak peer] in
        if self?.channel === peer && self?.connected == false { peer?.close() }
      }
    }
    func request(_ body: Object, reply: @escaping (Object) -> Void) {
      guard let channel else {
        reply(["error": "Disconnected"])
        return
      }
      let id = UUID().uuidString
      callbacks[id] = reply
      channel.send(["id": id, "body": body])
    }
  #endif
  func disconnect() {
    canChat = false
    #if os(macOS)
      listener?.cancel()
      listener = nil
      let waiting = pending
      pending = []
      waiting.forEach { $0.close() }
      project = ""
    #else
      callbacks.values.forEach { $0(["error": "Disconnected"]) }
      callbacks.removeAll()
    #endif
    channel?.closed = nil
    channel?.close()
    channel = nil
    connected = false
    invitation = ""
  }
}
