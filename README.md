# Paper Aero

Paper Aero runs coding sessions on an Apple Silicon Mac. The Apple apps load bundled Angular assets in WKWebView. The optional browser launcher serves the embedded UI on a random loopback port. Its SQLite database lives in `~/.paperaero/state.db`.

## Run the Apple apps

Open [PaperAero.xcodeproj](apple/PaperAero.xcodeproj) and select **Paper Aero Mac** → **My Mac**. Run with ⌘R. The app starts the bundled Rust helper over private standard input and output pipes. The helper opens no HTTP port. The browser launcher and the Mac app use the same database, so quit one before starting the other.

For iPhone or iPad choose **Paper Aero iOS**. Select a signing team in Xcode for a physical device. Both targets use the same local WebView assets. On a new checkout install web dependencies and build the container image first. The Xcode build phase runs npm and bundles the helper on the Mac.

To pair, open a project on the Mac, choose **View on iPhone** and **Copy pairing code**. Paste it into the phone app on the same Wi-Fi and tap **Connect**. Allow local network access if prompted. Anyone holding this temporary code can be the first device to join. Keep it private. The invitation expires in five minutes and closes after one connection. Choose **Stop sharing** to disconnect. A new code is required to reconnect. Pairing is read-only by default. After pairing, choose **Allow chat** on the Mac to let that phone send follow-ups to existing project sessions. This can trigger edits and model charges. Provider changes and approvals stay on the Mac. Disabling chat blocks new messages. Use Stop to cancel work already requested.

## Start a session

1. Open the Mac app. For browser mode instead, double-click **Paper Aero.command**. Leave Terminal open. The launcher opens the private browser link. Stop the daemon with Control-C. Keep the link private because it grants control of the daemon.
2. In **Providers**, enter a name, base URL ending in the provider’s API prefix (often `/v1`), and a key if required. Connect once. If discovery succeeds, a starting model is optional. Otherwise enter its ID manually. Changing a custom URL clears the key. Add one entry per model. HTTP is supported on localhost and private LAN IP addresses. Use HTTPS for public endpoints and to encrypt API keys and prompts. An optional API key goes into macOS Keychain. Input, cached input and output prices are USD per million tokens. A zero price or missing provider usage can make a paid call appear free.
3. Click **Choose folder** on the Mac or paste an absolute path. Use a trusted copy without secrets. The main folder is writable at `/workspace`, including all its subfolders. Sessions belong to the project and start at its root. Older sessions from subfolders appear in the same list.
   - Use **Add folders** to select separate folders, including siblings. Command-click to select several. Each starts read-only. Choose **Read and write** individually if needed. Sessions and their children see them at `/folders/<name>`. The session sidebar and **Changes** group Git edits by repository for the main folder and each attached folder, including read-only folders. Select each repository root directly. Paper Aero skips folders without Git and does not scan for nested repositories. Checkpoints and the automatic review diff cover only the main folder.
   - To change or revoke access, stop active sessions and open **Folder access** on the Mac. Choose **Remove** and **Save access** to detach a folder without deleting files. The iPhone viewer cannot grant access. The local browser picker requires Xcode with Swift 6.
   - In **Settings**, optionally choose a separate checker. The default is Strict with human review.
4. Choose **New session**, enter a title and optional brief, then choose the model and safety setting from the bottom toolbar. Press **Start**. Review requests in **Needs you**. Expand tool output, inspect child transcripts, or use **Changes** to review tracked edits. Untracked files appear by name. An ordinary dirty Git repository gets a recovery ref for tracked edits under `refs/paperaero/pre-<session>`. Paper Aero builds this snapshot on the Mac before starting the sandbox. It preserves the staged and working versions without modifying the Git index. Nested worktrees and submodules keep their recorded commit IDs. Changes inside them, untracked files, and projects rooted at a linked worktree with a .git file are outside checkpoint coverage. There is no automatic rollback.

Expand a provider to fetch its models. Search filters saved and loaded models locally. Use **Refresh models** to update an open provider's list. Opening a session or searching no longer fetches unrelated catalogs. Saved models and agent defaults remain available when discovery fails. ACP uses its agent default. Apple uses its on-device model.

Open a session and use the composer to continue the conversation. Enter sends and Shift+Enter inserts a line break. During a run, messages wait for the next model turn or the end of the current CLI invocation. The Mac can interrupt a run and continue immediately with queued messages. After completion, failure or Stop, a new message resumes the same session. A message queued before a failed or stopped turn is included on resume.

Select the model name on the Mac to change providers or models. After confirmation the old run and its children stop. The replacement receives the original task, saved conversation, tool commands and results, and child transcripts as labelled history. This can share sensitive project data and increase provider costs. Review the history before switching. Private provider state is unavailable. Paper Aero does not trim saved messages to fit a smaller model. If a provider rejects the history, the local session remains available to retry with a larger model.

## Project models and spending

On the Mac, open **Project model**, select a connection and choose any model from its live catalog. Paper Aero remembers the choice per project on this client. Existing sessions keep their own models. To switch one, use **Change model** in the session and review what history will be sent. Ollama Cloud works through an OpenAI-compatible connection at `https://ollama.com/v1`.

**Agent team** controls which additional models agents may delegate to in this project. Select a project model, then explicitly allow it under Agent team. API, Ollama and Apple agents may also use their own model. Subscription and CLI agents cannot be automatically selected as children. Child agents share project access and can incur charges. Removing a grant affects future delegation. Stop existing runs separately. Ask a manager to list models and delegate specific, separate files. Use Goal mode with independent checks and inspect the child transcripts.

On Mac and the paired read-only phone view, **Usage & spend** compares successful direct responses for the project, including children. Edit USD per million input, cached input and output tokens per connection and model. Rates apply to future calls across projects. All-zero rates or missing token counts are unpriced. Estimates exclude plan fees, external agents, checkers, plan drafting, interrupted calls and history before tracking. Cached tokens count toward input once. A rate change preserves prior estimates. Response speed includes provider wait time and excludes work done between calls. Checks show the latest known pass or failure per model and session, not a general quality score. Compare equivalent work and confirm actual charges with the provider.

## Providers

Select **Providers** to register a model or a coding agent. Use the selector in a new session to choose the connection. Removing a connection keeps its past transcripts. It is separate from revoking an account grant.

| Connection | Setup | Execution |
| --- | --- | --- |
| ChatGPT plan | Continue with ChatGPT, authorize plan usage in the browser and choose an eligible model in **New session → Model**. The first run saves that model automatically. | Rust streams Responses with storage disabled. A single account registration per local profile is supported. Use Manage usage to review limits. Sign out to revoke the refresh token. |
| OpenAI API or compatible endpoint | Supply a model ID and API credentials when required. | Streaming Chat Completions. Configured prices are estimates. |
| Anthropic API | Supply a Claude model ID and Console key. | Streaming Messages API with a local bash tool. Claude Code login is separate. |
| Ollama | Run Ollama on port 11434, refresh and add a locally installed tool-capable model. | Local Chat Completions. Verify the selected model is local if you require offline inference. |
| Apple Intelligence | Enable Apple Intelligence on a supported Mac with the on-device model downloaded. | A bundled Swift helper uses Foundation Models for structured turns. Short tasks work best. |

The [ChatGPT plan integration](https://developers.openai.com/siwc/token-sharing-open-source) is experimental and subject to eligibility, supported models, app limits and plan credits. Tokens remain in macOS Keychain. Paper Aero never reads another app’s login files for this connection. There is no automatic fallback to a paid API. Checker selection is restricted to Chat Completions models.

### Code or review with an installed agent

Sign in to Codex, Claude Code or OpenCode in Terminal. In **Providers → Coding agents**, select **Add agent**. Existing reviewer registrations can use either mode. Detection checks installation only. The client uses its own login, model defaults and billing. Check its account and usage limits before starting. Paper Aero does not measure CLI costs.

In **New session**, choose the agent and mode, then confirm that run.

- **Code** gives the client a per-session MCP tool named `paper/bash`. It can inspect files, make edits and run tests in the project's Apple Container with the same folder permissions, Git checkpoint and host command policy as built-in sessions. Review commands and results in the transcript. The VM has no outbound network. Stopping a session closes the tool and removes the VM. Edits remain on disk. The time limit is one hour. A coding run that never uses the VM tool is marked failed. A conversational follow-up may return a text-only answer, which is labelled in the transcript.
- **Review** sends the prompt and up to 100 KB of tracked changes to the CLI in a temporary directory without the VM tool. Review the diff for sensitive data first. This mode runs outside the VM with the CLI’s host privileges.

For Claude Code, the profile allows the client and its subprocesses to read the login keychain database file so macOS can locate its login. Install only trusted clients. In Code mode the CLI runs on the Mac in a temporary folder under a macOS file access profile. It retains network access, its credentials and client state. Model requests can include command output and project content. Keep client settings, plugins and hooks trusted. If the profile, CLI or MCP connection fails, there is no fallback to running project commands directly on the Mac. External agents require explicit user selection and cannot be safety checkers or automatically launched as children.

For **ACP**, set `PAPER_ACP_BIN` to the absolute path of an executable that starts an ACP v1 stdio client without arguments. Code mode requires support for stdio MCP servers supplied at session creation. The default profile allows client state in `~/.config/acp` and `~/.local/share/acp`. For a trusted wrapper around a supported client, set `PAPER_ACP_PROFILE` to `opencode`, `codex` or `claude` to use that client's state directories instead. ACP requests for additional client permissions are denied.

## Project manager

On Mac, choose a project and a direct model, then open **Project manager**. Enter an objective and up to twelve ordered criteria. Give each criterion a read-only command that exits zero on success in the offline Linux workspace. Save a version. Editing the objective or criteria creates a new version. Refresh reloads the saved version.

**Start goal** opens the brief for inspection. Optionally assign a coder and an independent reviewer from the project's allowed models. Assignments apply to this run. The manager delegates, and the runner requires completed child sessions for assigned roles, with the reviewer started after the latest coder finishes and bound to the same source as the final checks. The reviewer receives the saved objective and checks directly. Open the review link to inspect the findings before accepting. Each worker has up to 15 commands within the team's shared 60-command allowance. Team cost includes children. Unpriced requests stay separate.

With distinct assigned roles, **Allow one automatic repair** lets the runner respond to a blocked review. This option starts off for each goal. A repair can incur model charges and shares the original time and command allowance. Paper Aero sends the saved objective, checks and up to 4,000 characters of findings to the assigned coder. On a source change, it requests a fresh independent review without the prior findings. Both extra workers use the offline workspace with Mac commands and further delegation disabled.

The runner reserves one repair per run before launching it. An unchanged patch, another rejection, a failed check or an interrupted repair requires attention. A successful repair still needs the original checks and human acceptance. The option controls the runner's automatic retry. The usual model-directed workflows remain available.

An assigned review requires a standalone `PASS` on the first line. A `BLOCK` requires a source change before another review in a run with a coder. An `INCONCLUSIVE` review or unclear answer leaves the goal unverified and allows a fresh review after resolving the setup issue. A completed reviewer session alone cannot verify a goal. This also applies to earlier reviews without a clear verdict. Historical reviews keep their outcome, but do not certify changed inputs.

**Checks passed** means the newest managed run reached review or completion and the checks passed together against the current version and source snapshot. Acceptance remains your decision. Paper Aero fingerprints the project and granted folders, excluding `.git`, `target`, `DerivedData` and `.DS_Store`. It checks again on acceptance. Checks only establish what their commands test. A new request after a run changes the goal, so start the saved project goal again to produce fresh evidence.

## Chat and goals

Choose **Chat** in the new session toolbar for ordinary replies, or switch to **Goal** to keep working toward a checked outcome. Existing chats and API calls without a goal keep the ordinary turn loop. Checking a goal requires Code mode or a direct model. A review-only provider session cannot run checks.

- Write up to 12 ordered milestones or draft them with a compatible model. Review the proposed commands before starting. Use small, read-only tests specific to the deliverable. They run with errexit and pipefail in the offline VM after the agent replies. Earlier checks run again as work advances. Check output is visible to the model.
- Each stage can require a Mac operation. The host records its inputs, approval, exit status and evidence. A launch requires human review even if the process survived and the screenshot passed the blank-image check. Confirm the actual content and scope yourself. Review is invalidated if the tracked input tree changes.
- A failed check returns evidence to the agent. Repeated identical failures or three unsuccessful checks block progress. A goal starts with 60 commands and an hour by default. The allowance carries across model switches and resumes. Extend a paused goal explicitly if needed.
- For direct-model build goals, the runner periodically compares project inputs and the latest host operation. After 12 commands without a change, it asks the agent to try a runnable step or identify the missing capability. After 24 commands without a Rust Simulator build attempt, the runner also lists unverified static libraries from the previous launch workspace, where available. If a later stage has one new static library depending on the previously launched package, Paper Aero can ask for approval to run `paper-mac ios-compile PACKAGE`. This builds the library in a snapshot for compiler feedback. It does not launch an app or satisfy the launch requirement. Long resumed goals retain all user requests, system events and recent results in the prompt. The full transcript remains available inside the session under a read-only path in `/sources/logs`.
- An unanswered request expires after 90 seconds. Resume to request permission again. A refusal prevents automatic retries of that operation with identical inputs. After a daemon interruption, review unknown host outcomes before authorizing a retry. Acknowledging an interruption grants no permission.
- With approval, `paper-mac source owner/repo HEAD` or a full commit SHA fetches a public GitHub tree under `/sources/<sha>` read-only. Links and submodules are omitted. Copy the files you need into a separate directory in the project before editing.
- From a Cargo workspace, `paper-mac ios-static package path/to/main.m` requests a reviewed build of a Rust static library with an Objective-C launcher. It copies regular files, pins the lockfile, builds for Apple Silicon Simulator, links a fixed framework set and launches in a disposable device. **Cargo and Xcode can execute third-party code on your Mac with your account and network access.** Inspect dependencies and build scripts before approving. The VM never gets a general Mac shell. Missing tools, missing source and denied access cannot establish a negative technical finding.
- To test a RAW workload, use `paper-mac ios-static package path/to/main.m photos` with a relative folder in the reviewed Cargo workspace. A disposable Simulator receives up to 200 regular RAW files (12 GiB total) directly in Documents. Selection uses the filename extension and skips subfolders. Set **Required RAW file count** on the milestone to require exactly that number. The host verifies delivered bytes by SHA-256 and records count, size and digest. Only approve files the app may read. Inspect rendering and measure performance separately.
- **Needs you** lists pending approvals, blocked or paused goals, and goals awaiting acceptance. Use **Host commands** to inspect a launch screenshot. A goal with only manual review cannot be marked complete by the agent.

Use `paper-mac list` inside a project VM. The bridge provides `paper-mac cargo-fetch` (locked fetch), `paper-mac cargo-ios` (locked Rust check for aarch64-apple-ios-sim), `paper-mac ios-test SCHEME` and `paper-mac ios-run SCHEME`. Run Xcode operations from the project directory with an unambiguous scheme. They use a temporary Simulator and derived data. Launch expects one Debug app and checks the process and retries blank captures. Set a 600-second shell timeout for builds. Only approve trusted projects, including build scripts, dependencies and workspace configuration, because these operations run with your Mac account and network access.

### Follow-ups and iPhone development builds

A new message after a goal stops keeps the transcript and starts a fresh objective. The previous checks remain in history. Requests to open a project in Xcode require an observed workspace load. Requests to deploy to an iPhone require both that check and a signed launch. Other goal follow-ups use manual review. Messages received during a run steer the current objective. A missing Mac capability can be reported with `paper-mac request "description"`. This records a blocker for the operator and grants no additional command permissions.

The supported device recipe uses a Rust static library and a standalone Objective-C iOS entry point. Install the Rust `aarch64-apple-ios` target, pair the phone in Xcode, and configure development signing in Xcode. On the Mac, put the ten-character Apple team identifier in `~/.paperaero/apple-team`. Keep signing credentials in the Mac keychain.

1. From the Cargo workspace, `paper-mac xcode-open PACKAGE path/to/main.m [RAW_FOLDER]` requests a device build and opens a generated single-window Xcode host in `~/.paperaero/xcode`. The project contains the compiled library and a copy of the entry file. Rebuild from the workspace after source changes. Review Cargo scripts and sample data before approving. End the milestone for verification.
2. `paper-mac ios-devices` requests the paired physical iPhone names and session-specific tokens. Check the device name in the approval prompt.
3. From the same unchanged workspace, `paper-mac ios-device TOKEN` requests development signing, device registration and provisioning, then installs or replaces the session app. The signed project uses the fixed host template and reviewed inputs. Sample files ship inside the app and are copied to Documents on first launch. Keep the phone unlocked. Paper Aero checks the launched process after five seconds. Inspect the screen on the phone to confirm rendering.

## MCP servers

Open **Settings → MCP servers** on the Mac. Choose **All projects** or a specific project. A same-name project entry takes precedence even when off. Removing the override restores the global entry.

- **Add server** accepts a local executable with a JSON array of arguments or a Streamable HTTP URL. Use environment variable names available to the Mac app for credentials. Manual arguments are saved locally in plain text.
- **Import from Codex or Claude** previews Codex config.toml (including CODEX_HOME), Claude Code ~/.claude.json and Claude Desktop settings. Project scope also checks .codex/config.toml, .mcp.json and the matching Claude Code project. Imported definitions stay in the source files. Changes require a fresh import and tool selection. OAuth sessions and legacy SSE endpoints are unsupported.
- Review the source file, executable and arguments first. **Discover tools** runs the command with your Mac account or contacts the remote server. Choose tools, grant main agent or sub-agent access and **Save access**. Refresh to discover changes. Each call starts a fresh connection and requires approval. Treat tool results as untrusted and review any data sent to a server.
- Agents can inspect the permitted catalog with `mcp list` and `mcp tools docs`, then request `mcp call docs search '{"query":"example"}'`. The existing mcp-call shim remains compatible. The Mac settings screen manages new entries. File-based legacy servers remain in mcp.json.

## Boundaries

- Each session uses a separate offline Linux VM at UID 501 and GID 20. Children share the project files. The maximum child depth is two and each project permits four concurrent children. The model gets one bash tool, a 120-second default command timeout, and up to 600 seconds per command. No spending cap is enforced. Stop sessions from the UI.
- The guest socket connects to the daemon through a dedicated container exec stream. The guest does not mount a host socket. Commands return buffered output. The checker can veto a command. Strict asks before all eligible host calls. Balanced and Trusted skip review only for exact version queries. Custom flags, arbitrary forge operations and force pushes are disabled. Git push accepts no arguments and targets the current feature branch on origin.
- Approved commands can run project-controlled code with your Mac account and network access. Verify the code, branch and remote first. Only register trusted tools and endpoints. Model requests may include file contents, host command results and child summaries. The optional checker receives command metadata and changed file names. A child can select any registered provider. The local database contains unencrypted transcripts and audit records.
- For legacy registration of a local stdio MCP server, create `~/.paperaero/mcp.json` outside all projects. Use a map such as `{"docs":{"command":"/absolute/path/to/server","args":[],"tools":["search"]}}`. The guest calls `mcp-call docs search '{"query":"example"}'`. Each invocation starts a new server after review.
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
python3 tests/coding.py  # fixture CLIs, real Apple Container, no model billing
cargo clippy --all-targets -- -D warnings
python3 tests/run.py
python3 tests/goals.py  # optionally add --expiry (90 seconds), --public (public GitHub fetch), --static (Rust Simulator fixture) or --simulator for a generated SwiftUI launch fixture (requires Xcode and Ruby xcodeproj)
python3 tests/manager.py
(cd web && node smoke.mjs && node manager-test.mjs)
./target/debug/paperaerod
```

The Apple helper requires a recent macOS SDK. Xcode and the launcher build it automatically. For a manual build run `xcrun swiftc -parse-as-library runtime/AppleModel.swift -o target/debug/paper-apple`.

The image builder uses a networked Alpine download step with DNS 1.1.1.1. Session containers start with networking disabled. Rebuild the Angular bundle before recompiling the daemon after UI changes. Set PAPER_HOME to a dedicated private state directory for isolated testing. PAPER_PORT defaults to an ephemeral port.

## Local development signing

Create `apple/Signing.local.xcconfig` with `DEVELOPMENT_TEAM = YOUR_TEAM_ID` to use your own signing team across Mac and iOS builds. Git ignores this file. The Mac build passes the selected signing identity to the bundled helpers. After switching from local ad hoc signing, Keychain may ask for access again.

### Visual verification

In Project manager on the Mac, enter a project-relative path to a self-contained HTML export (up to 4 MiB) and a short label that must be visible. Leave both fields empty to skip this check. The last stage runs the normal check first. Paper Aero then opens the export offline in Chrome at 1280 × 800 and 393 × 852. Inline styles and embedded images and fonts work. Scripts and external requests are disabled.

A missing label, blank render or detected overflow blocks verification. Open Desktop and Phone to inspect the captured screens before accepting. Screenshots are stored locally and visible on paired phones with access to the project. Use sample data for sensitive screens. This checks a static layout. Test live interactions separately.

The Mac needs Google Chrome and Node. Run the extended integration suite with `PAPER_VISUAL_TEST=1 PAPER_MERGE_TEST=1 python3 tests/manager.py`. The merge tests use a local GitHub fixture.

### Merging a pull request

A top-level session at a repository root with a GitHub origin can request
`gh pr merge NUMBER --match-head-commit FULL_LOWERCASE_SHA --merge`.
The Mac shows the target for approval and checks the PR again before sending the merge. A new head commit, changed target, draft or outstanding required checks stop the operation. Review the current PR before requesting another merge.

## Independent repair checks on macOS

The optional local supervisor in [runtime/review](runtime/review) runs against a dedicated Paper Aero profile. The first adapter covers Maple Preview M0 on a Mac. A direct, single-stage managed coding session keeps its session ID, model, project, original goal and saved checks across repairs. An ordinary chat follow-up still starts a new objective.

The supervisor accepts session IDs and a trusted reference JPEG. It owns its engine process. Use an idle profile with a signed engine and paper-viewer side by side. It needs Python 3.10+, SwiftPM, Apple Container and existing screen capture authorization. Example from the repository root with environment variables set for the chosen profile and approved provider:

```sh
PAPER_HOME="$PROFILE" python3 runtime/review/supervise.py \
  --engine "$ENGINE" --reference "$REFERENCE" --output "$PRIVATE_EVIDENCE" \
  --reviewer "$REVIEW_ENDPOINT_ID" "$REVIEW_MODEL" "$SESSION_ID"
```

Use `--resume-repair` to retry eligible stalls once per distinct input snapshot, up to three times per session per invocation. Host approvals remain separate.

The optional reviewer receives source files and the objective. Omit that flag for deterministic verification alone. No image files, earlier verdict or conversation history are attached to a review. Only use a provider approved for this source. The model has no tools and cannot issue build commands. Unknown claims require investigation. Only reproduced check IDs select the predefined repair instructions.

**Host permissions.** Keep the evidence directory private, outside all mounted projects. A pending file names a snapshot for operator review. Inspect its complete Swift package, tests, scripts and launch behavior before renaming that exact .pending file to .approved. This authorizes root Swift tests and the verified viewer launch plus compilation, packaging and execution in a separate staging directory with your Mac account. The directory isolates files, not permissions. Only use trusted sources. Never approve by wildcard. The normal bridge timeout still applies. Changed inputs require new permission.

**Evidence.** Each attempt saves release and missing-fixture logs, operator-owned XCTest results, a launch request intercepted via PATH, three explicit-file probes and one no-argument probe, then a receipt bound to the project digest. The fixture is the public Nikon iss030e122639.NEF. The two project APIs have different test adapters. A failing check opens a new round in the original session, up to three. A stale snapshot, missing evidence or unexpected host command stops verification. A clean result returns to human review. It does not merge, publish, certify cold-start time, or establish production readiness. Use an external controlled cold-start measurement for the 250 ms criterion.

### Native project supervision

The native Mac engine runs an opt-in Rust worker while the stdio app or a trusted local client owns the profile. Each enrolled direct managed goal has a durable SQLite job, event history and retry budget. A closed app does no work. Reopening the profile reconciles the saved state. Interrupted actions require investigation.

Send these operations over native stdio, using the managed session ID as `id`.

- `supervise` with `confirm: true` and `recipe: "managed"` monitors the saved project checks. Only an eligible Swift test goal with a recognized safe stop can resume automatically. Each input digest gets one such retry, with at most three across restarts. The worker never grants host permissions or accepts a goal.
- `supervision` returns the job, recent events and, at approval or review, the current Swift input hash. The supervisor gates human acceptance on fresh evidence. A verified job covers the enrolled checks only. A blocked job remains available for diagnosis.
- `recipe: "maple-m0"` also requires the isolated single-stage Mac viewer workspace described above, with a separate known reference JPEG at `PAPER_HOME/maple-reference.jpg`. The signed application supplies the Python test adapter and the screen probe. The adapter runs a single test suite and returns confirmed failure descriptions. Rust owns the decisions, follow-ups and termination. No Python supervisor process is required.
- For that recipe, inspect the full source, dependencies, tests and scripts outside the sandbox. Only for trusted inputs, send `supervisorGrant` with `confirm: true` and the reviewed `inputs` hash. This is a one-use, 30-minute authorization to compile, test, package and launch those exact inputs on your Mac under your account. SwiftPM build output is excluded from staging. The normal bridge approval for the workspace Swift test and debug viewer is separate. Neither approval substitutes for the other.

Evidence for each staged release attempt is in `PAPER_HOME/verification/<session>/<attempt>/`. An unfamiliar test failure blocks verification. A recognized regression goes back to the original coding session with a maximum of three repair rounds. The Maple recipe checks functional behavior only. Its timings include capture overhead and do not prove a cold launch. The independent model reviewer is separate from the deterministic Mac checks.

If the test adapter exits inconclusively, inspect the saved logs and correct the verifier first. While the session is still in review, an operator can supply a new explicit grant with `retryVerification: true` and the current reviewed inputs. This only reopens a verification failure. It does not reset the recovery budget, restart a blocked coder, or authorize an interrupted operation. A captured portrait mismatch is a defect. A missing capture is inconclusive.

The Maple recipe narrows the host command list to the root Swift test and its approval flow. A request for Swift test help returns the existing invocation. To reassess a previously blocked Swift test alias, send `reassessSupervisor` with `confirm: true`. The worker validates the request against the latest bridge audit, clears old release permissions and rechecks recovery policy in the restart transaction. A new test still requires a new approval. Incomplete managed model streams are retried at most twice per session before surfacing an error. Incomplete tool calls are never dispatched.
