# Paper Aero for the desktop

The one conversation as a desktop app for Mac, Windows and Linux, drawn with [GPUI](https://gpui.rs), the UI framework Maple's desktop app uses. iPhone and iPad get a Swift app around the web screens instead.

It is a client of a home, the same `core/` API the web app talks to. Nothing of the conversation lives in the app. A home is a Paper Aero of its own, on this computer or another one, or one that another server hosts.

What it does today:

- Opens the conversation and follows it live: answers appear as they are written.
- Lays it out like the web app's simple chat: your words in a bubble, the newest answer's first short sentence set large, and a line from an answer to the work it started, with what each worker is doing. Work you can't see is listed above the box.
- A box to type in, with the keys you expect on each system, input methods, undo, copy and paste. Enter sends, Shift-Enter starts a new line. A long paste becomes a document, as on the web. Add files with + or Cmd/Ctrl-O.
- The draft is shared with your other devices, both ways.
- Answers a worker's question with its short replies, and a worker's request for a yes with the same card as the web: yes, no, and exactly what would happen.
- Opens a worker's own page from its title: how it is going, what it was asked, what it wrote as it is written, and a conversation with that worker. In a window at least 1100 px wide the page stands next to the conversation.
- Fetches earlier messages as you scroll up (or press Page Up), and goes to one message when another page asks for it.
- Stops or tries again what you asked.
- Notes: what is kept from the conversation, which you can correct or forget.
- Models: which ones answer, your ratings and limits, and connecting another. The one the conversation uses can be changed from the top of the window.
- Home: opens another home, keeps the ones you know, and signs in to them (below).
- Search with Cmd/Ctrl-F, which takes you to what it found.

Plug-ins and talking out loud are only in the web app so far.

## Run it

You need Rust (the version in `rust-toolchain.toml` is installed for you by rustup). On Linux also the X11, Wayland and xkbcommon development packages and a Vulkan driver:

```bash
sudo apt-get install libxkbcommon-dev libxkbcommon-x11-dev libwayland-dev libvulkan-dev \
  libx11-xcb-dev libxcb-xkb-dev libfontconfig-dev mesa-vulkan-drivers
```

Start the standalone server without sign-in on this computer, then the app:

```bash
(cd standalone && WITHOUT_SIGN_IN=yes bun run start)
(cd desktop && cargo run -- --home http://localhost:8787)
```

Without `--home` the app asks where your Paper Aero is, and remembers it.

## Homes and signing in

The app asks for an address the first time, and opens the home it last had after that. `--home <address>` or `PAPER_AERO_HOME` opens a home without asking or remembering anything, which only works for one that is open to this computer.

| Home | How this computer gets in |
| --- | --- |
| Paper Aero on this computer, without sign-in | Nothing to do |
| Paper Aero on another computer | Paste the link it gives a device that is signed in. The link works once and names the certificate to expect |
| Paper Aero hosted by another server | The app shows a number and opens the browser, where you pick the same number |

The key for a home is kept in the system's keychain: Keychain, Credential Manager or the Secret Service. Without one it is only held until the app closes. A hosting server's key changes each time it is used, so only one copy of the app can be open. Addresses other than this computer have to be https. `src/access.rs` has the connection and the keys, `src/sign_in.rs` the two ways in.

## Work on it

```bash
cargo test && cargo clippy --all-targets && cargo fmt --check
```

Colours, type and fonts come from Transit in the Maple repo: `scripts/pull-transit.sh <maple checkout>` refreshes `src/transit_tokens.rs` and `assets/fonts/` with the web app's copies.

## Packages

`.github/workflows/desktop.yml` checks and builds all of these when `desktop/` changes, starts the Linux and Windows ones, and keeps them as artifacts of the run. On macOS it only builds and tests. Nothing is published, and **nothing is signed**: Windows SmartScreen warns before it opens the installer or the app.

| System | Files | Made by |
| --- | --- | --- |
| Linux, x86-64 | `.deb`, `.AppImage` | `packaging/linux/package.sh` |
| Windows 10 and later, x64 | portable `.zip`, installer for the current user | `packaging/windows/package.ps1` |

Build with `cargo build --release` from this folder first; each script says what else it needs and writes to `target/packages/`. `smoke.sh` and `smoke.ps1` next to them start the result and check that its window opens and it stays up.

- The Linux packages need glibc 2.39 (Ubuntu 24.04, Debian 13) or later, because they are built on Ubuntu 24.04, and a Vulkan driver.
- The icon is the web app's; `packaging/icon.sh` copies it again when that changes.
