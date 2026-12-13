# Paper Aero

Paper Aero runs coding sessions on an Apple Silicon Mac. The Apple apps load bundled Angular assets in WKWebView. The optional browser launcher serves the embedded UI on a random loopback port. Its SQLite database lives in `~/.paperaero/state.db`.

## Run the Apple apps

Open [PaperAero.xcodeproj](apple/PaperAero.xcodeproj) and select **Paper Aero Mac** → **My Mac**. Run with ⌘R. The app starts the bundled Rust helper over private standard input and output pipes. The helper opens no HTTP port. The browser launcher and the Mac app use the same database, so quit one before starting the other.

For iPhone or iPad choose **Paper Aero iOS**. Select a signing team in Xcode for a physical device. Both targets use the same local WebView assets. On a new checkout install web dependencies and build the container image first. The Xcode build phase runs npm and bundles the helper on the Mac.

To pair, open a project on the Mac, choose **View on iPhone** and **Copy pairing code**. Paste it into the phone app on the same Wi-Fi and tap **Connect**. Allow local network access if prompted. Anyone holding this temporary code can be the first device to join. Keep it private. The invitation expires in five minutes and closes after one connection. Choose **Stop sharing** to disconnect. A new code is required to reconnect.

## Start a session

1. Open the Mac app. For browser mode instead, double-click **Paper Aero.command**. Leave Terminal open. The launcher opens the private browser link. Stop the daemon with Control-C. Keep the link private because it grants control of the daemon.
2. In **Endpoints**, enter a name, base URL ending in the provider’s API prefix (often `/v1`), and exact model ID. Add one entry per model. HTTPS is required except for loopback HTTP. An optional API key goes into macOS Keychain. Input, cached input and output prices are USD per million tokens. A zero price or missing provider usage can make a paid call appear free.
3. Add an absolute project directory. Use a disposable, trusted copy without secrets. Select a subfolder to set the initial working directory. The entire project remains writable. In **Settings**, optionally choose a separate checker. The default is Strict with human review.
4. Choose **New session**, enter the task and press **Start**. Review requests in **Needs you**. Expand tool output, inspect child transcripts, or use **Changes** to review tracked edits. Untracked files appear by name. An ordinary dirty Git repository gets a recovery ref for tracked edits under `refs/paperaero/pre-<session>`. There is no automatic rollback. Linked worktrees with a .git file and untracked files are outside checkpoint coverage.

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
cargo clippy --all-targets -- -D warnings
python3 tests/run.py
(cd web && node smoke.mjs)
./target/debug/paperaerod
```

The image builder uses a networked Alpine download step with DNS 1.1.1.1. Session containers start with networking disabled. Rebuild the Angular bundle before recompiling the daemon after UI changes. Set PAPER_HOME to a dedicated private state directory for isolated testing. PAPER_PORT defaults to an ephemeral port.
