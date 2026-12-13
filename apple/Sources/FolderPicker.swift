#if os(macOS)
import AppKit

@MainActor
func chooseFolders(multiple: Bool) -> [String] {
  let panel = NSOpenPanel()
  panel.canChooseDirectories = true
  panel.canChooseFiles = false
  panel.allowsMultipleSelection = multiple
  panel.resolvesAliases = true
  panel.message = multiple ? "Choose extra folders for this project" : "Choose the main project folder"
  panel.prompt = multiple ? "Add folders" : "Choose folder"
  guard panel.runModal() == .OK else { return [] }
  return panel.urls.map { $0.resolvingSymlinksInPath().path }
}
#endif
