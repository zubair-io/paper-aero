import Foundation
import FoundationModels

@available(macOS 26, *)
@Generable
struct Turn {
  @Guide(
    description: "Use bash for unfinished work. Select final when the task is complete.",
    .anyOf(["bash", "final"]))
  var action: String
  @Guide(description: "Raw shell command for bash, or the answer to the user for final.")
  var content: String
}
@main struct AppleModel {
  static func main() async {
    guard #available(macOS 26, *) else {
      print("Requires macOS 26 or later")
      exit(1)
    }
    let model = SystemLanguageModel.default
    guard model.isAvailable else {
      print(model.availability)
      exit(1)
    }
    if CommandLine.arguments.contains("--probe") {
      print("available")
      return
    }
    do {
      let messages =
        try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile())
        as? [[String: Any]] ?? []
      let access = messages.first?["folder_access"] as? String ?? ""
      let session = LanguageModelSession(
        model: model,
        instructions: """
          You control one bash tool. The tool runner performs commands for you. Select bash only for an unfinished action. After a successful tool result, select final and answer the original request using the observed output. Never rerun a successful command. If copying a file use cp to preserve its contents. You work in an offline Linux VM within /workspace. Preserve existing work. \(access)
          """)
      let prompt = messages.dropFirst().map { m in
        let role = m["role"] as? String ?? ""
        if let calls = m["tool_calls"] as? [[String: Any]],
          let call = calls.first?["function"] as? [String: Any]
        {
          return "Already executed: \(call["arguments"] as? String ?? "")"
        }
        if role == "tool" {
          return "Observed result of completed command:\n\(m["content"] as? String ?? "")"
        }
        return "\(role): \(m["content"] as? String ?? "")"
      }.joined(separator: "\n")
      let turn = try await session.respond(
        to: prompt, generating: Turn.self, options: GenerationOptions(samplingMode: .greedy)
      ).content
      print(
        String(
          decoding: try JSONSerialization.data(withJSONObject: [
            "action": turn.action, "content": turn.content,
          ]), as: UTF8.self))
    } catch {
      print("Apple model could not complete this turn. Check model availability and context size.")
      exit(1)
    }
  }
}
