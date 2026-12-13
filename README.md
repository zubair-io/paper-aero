# Paper Aero

Paper Aero runs coding sessions on an Apple Silicon Mac. The Apple apps load bundled Angular assets in WKWebView. The optional browser launcher serves the embedded UI on a random loopback port. Its SQLite database lives in `~/.paperaero/state.db`.

## Run the Apple apps

Open [PaperAero.xcodeproj](apple/PaperAero.xcodeproj) and select **Paper Aero Mac** → **My Mac**. Run with ⌘R. The app starts the bundled Rust helper over private standard input and output pipes. The helper opens no HTTP port. The browser launcher and the Mac app use the same database, so quit one before starting the other.

For iPhone or iPad choose **Paper Aero iOS**. Select a signing team in Xcode for a physical device. Both targets use the same local WebView assets. On a new checkout install web dependencies and build the container image first. The Xcode build phase runs npm and bundles the helper on the Mac.

To pair, open a project on the Mac, choose **View on iPhone** and **Copy pairing code**. Paste it into the phone app on the same Wi-Fi and tap **Connect**. Allow local network access if prompted. Anyone holding this temporary code can be the first device to join. Keep it private. The invitation expires in five minutes and closes after one connection. Choose **Stop sharing** to disconnect. A new code is required to reconnect.

## Start a session

1. Open the Mac app. For browser mode instead, double-click **Paper Aero.command**. Leave Terminal open. The launcher opens the private browser link. Stop the daemon with Control-C. Keep the link private because it grants control of the daemon.
2. In **Providers**, enter a name, base URL ending in the provider’s API prefix (often `/v1`), and exact model ID. Add one entry per model. HTTPS is required except for loopback HTTP. An optional API key goes into macOS Keychain. Input, cached input and output prices are USD per million tokens. A zero price or missing provider usage can make a paid call appear free.
3. Click **Choose folder** on the Mac or paste an absolute path. Use a trusted copy without secrets. The main folder is writable at `/workspace`, including all its subfolders. Selecting a subfolder only changes the starting directory.
   - Use **Add folders** to select separate folders, including siblings. Command-click to select several. Each starts read-only. Choose **Read and write** individually if needed. Sessions and their children see them at `/folders/<name>`. Git checkpoints and the changes view cover only the main folder.
   - To change or revoke access, stop active sessions and open **Folder access** on the Mac. Choose **Remove** and **Save access** to detach a folder without deleting files. The iPhone viewer cannot grant access. The local browser picker requires Xcode with Swift 6.
   - In **Settings**, optionally choose a separate checker. The default is Strict with human review.
4. Choose **New session**, enter the task and press **Start**. Review requests in **Needs you**. Expand tool output, inspect child transcripts, or use **Changes** to review tracked edits. Untracked files appear by name. An ordinary dirty Git repository gets a recovery ref for tracked edits under `refs/paperaero/pre-<session>`. There is no automatic rollback. Linked worktrees with a .git file and untracked files are outside checkpoint coverage.

## Providers

Select **Providers** to register a model or an external reviewer. Use the selector in a new session to choose the connection. Removing a connection keeps its past transcripts. It is separate from revoking an account grant.

| Connection | Setup | Execution |
| --- | --- | --- |
| ChatGPT plan | Continue with ChatGPT, authorize plan usage in the browser and choose an eligible model. | Rust streams Responses with storage disabled. A single account registration per local profile is supported. Use Manage usage to review limits. Sign out to revoke the refresh token. |
| OpenAI API or compatible endpoint | Supply a model ID and API credentials when required. | Streaming Chat Completions. Configured prices are estimates. |
| Anthropic API | Supply a Claude model ID and Console key. | Streaming Messages API with a local bash tool. Claude Code login is separate. |
| Ollama | Run Ollama on port 11434, refresh and add a locally installed tool-capable model. | Local Chat Completions. Verify the selected model is local if you require offline inference. |
| Apple Intelligence | Enable Apple Intelligence on a supported Mac with the on-device model downloaded. | A bundled Swift helper uses Foundation Models for structured turns. Short tasks work best. |

The [ChatGPT plan integration](https://developers.openai.com/siwc/token-sharing-open-source) is experimental and subject to eligibility, supported models, app limits and plan credits. Tokens remain in macOS Keychain. Paper Aero never reads another app’s login files for this connection. There is no automatic fallback to a paid API. Checker selection is restricted to Chat Completions models.

**External reviews run on the Mac outside the VM.** Sign into Codex, Claude Code or OpenCode in Terminal before adding it. Detection checks installation only. For ACP set PAPER_ACP_BIN to the absolute path of a trusted executable that starts an ACP v1 stdio agent without arguments. The selected CLI owns its authentication, defaults, permissions and billing. Paper Aero starts it in a temporary directory and sends your prompt and up to 100 KB of the current tracked diff after explicit confirmation. Review the diff for sensitive material first. Third-party software retains its own host privileges. Reviews cannot be triggered by sub-agents or used as safety checkers.

## Boundaries

- Each session uses a separate offline Linux VM at UID 501 and GID 20. Children share the project files. The maximum child depth is two and each project permits four concurrent children. The model gets one bash tool, a 120-second default command timeout, and up to 600 seconds per command. No spending cap is enforced. Stop sessions from the UI.
- The guest socket connects to the daemon through a dedicated container exec stream. The guest does not mount a host socket. Commands return buffered output. The checker can veto a command. Strict asks before all eligible host calls. Balanced and Trusted skip review only for exact version queries. Custom flags, arbitrary forge operations and force pushes are disabled. Git push accepts no arguments and targets the current feature branch on origin.
- Approved commands can run project-controlled code with your Mac account and network access. Verify the code, branch and remote first. Only register trusted tools and endpoints. Model requests may include file contents, host command results and child summaries. The optional checker receives command metadata and changed file names. A child can select any registered provider. The local database contains unencrypted transcripts and audit records.
- To register a local stdio MCP server, create `~/.paperaero/mcp.json` outside all projects. Use a map such as `{"docs":{"command":"/absolute/path/to/server","args":[],"tools":["search"]}}`. The guest calls `mcp-call docs search '{"query":"example"}'`. Each invocation starts a new server after review.
- This is a proof of concept. Pairing was tested on an iPhone simulator. Physical device pairing, a production security assessment, a live paid provider call and a real push remain unverified.

## Build and test

Use Apple Silicon macOS, Apple Container, Homebrew, Rust, Node with npm, Python 3 and Git. The browser test uses installed Chrome. The integration test uses the GitHub CLI version command, a temporary project, a local OpenAI-compatible SSE fixture and a local MCP fixture.

```sh
brew install container
container system start --enable-kernel-install
rustup target add aarch64-unknown-linux-musl
sh runtime/build.sh
(cd web && npm ci && npm run build)
cargo build --locked
cargo test --locked
python3 tests/providers.py
cargo clippy --all-targets -- -D warnings
python3 tests/run.py
(cd web && node smoke.mjs)
./target/debug/paperaerod
```

The Apple helper requires a recent macOS SDK. Xcode and the launcher build it automatically. For a manual build run `xcrun swiftc -parse-as-library runtime/AppleModel.swift -o target/debug/paper-apple`.

The image builder uses a networked Alpine download step with DNS 1.1.1.1. Session containers start with networking disabled. Rebuild the Angular bundle before recompiling the daemon after UI changes. Set PAPER_HOME to a dedicated private state directory for isolated testing. PAPER_PORT defaults to an ephemeral port.
