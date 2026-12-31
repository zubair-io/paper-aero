# Paper Aero for the desktop

The one conversation as a desktop app for Mac, Windows and Linux, drawn with [GPUI](https://gpui.rs). iPhone and iPad get a Swift app around the web screens instead, which can also be built with this one behind a switch ([ios/README.md](../ios/README.md#the-gpui-chat)).

On a Mac it holds a whole Paper Aero of its own: pick **Start here on this Mac**, then a model. It can also open one that runs elsewhere.

It is a client of a home, the same `core/` API the web app talks to. Nothing of the conversation lives in the window. A home is a Paper Aero of its own, on this computer or another one, or one inside another app that hosts it. The desktop app doesn't know which: it gets an address, and the home says the rest ([CONNECTING.md](../CONNECTING.md)).

What it does today:

- Opens the conversation and follows it live: answers appear as they are written.
- Lays it out like the web app: your words and Paper Aero's in bubbles, a line without one where a worker only says how its work is going, and a row to open each piece of work. What needs you is a question beside a red line: in a column next to the conversation, or above the box in a window under 1000 px.
- A box to type in, with the keys you expect on each system, input methods, undo, copy and paste. Enter sends, Shift-Enter starts a new line. A long paste becomes a document, as on the web. Add files with + or Cmd/Ctrl-O.
- The draft is shared with your other devices, both ways.
- Answers a worker's question with its short replies or in your own words, opens finished work for your review, and answers a worker's request for a yes with the same card as the web: yes, no, and exactly what would happen.
- Opens a worker's own page from its title: how it is going, what it was asked, what it wrote as it is written, and a conversation with that worker. In a window at least 1100 px wide the page stands next to the conversation.
- Shows the photos an answer found under its words. All of them open on a page of their own, next to the conversation in a wide window, and one opens large, with the arrow keys for the others.
- Fetches earlier messages as you scroll up (or press Page Up), and goes to one message when another page asks for it.
- Stops or tries again what you asked.
- Notes: what is kept from the conversation, which you can correct or forget.
- Connections: the computers, projects and data the home has, whether they work, and adding a project by picking its folder. When another computer asks to be used, you say yes or no there.
- This computer: lets a home on another computer work on projects here, the ones you add, while the app is open (below).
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

## Paper Aero inside the app

The Mac app comes with the server (`standalone/src/inside.ts`), its pages for a browser, and [Ollama](https://ollama.com)'s engine. **Start here on this Mac** starts them.

- **They live as long as the app.** A server that stops is started again, and quitting ends all of it, also when the app crashes. So reminders and longer work wait while the app is closed.
- **Only the app gets in.** It makes a new key each time and hands it to the server where no other program can read it. The server answers on this computer only. **Open in Browser**, in the app's menu, lets your browser in with a link that works once: plug-ins and Talk are there.
- **The model.** The first start lists what Ollama and LM Studio already have here, and offers Muse Glimmer 1.5 (19 GB). That download can be paused and goes on by itself after a break or a restart. It runs in an engine of its own, so an Ollama you have is never changed. We know it works well with 48 GB of memory. With less than 32 GB it isn't offered.
- **Where it is.** Everything is in `~/Library/Application Support/Paper Aero`: the conversation in `home`, the model in `home/engine`, and what the server said in `server.log`. Keys of providers you connect aren't locked in that folder yet.

To try it without packaging, put `paper-aero-server`, `web` and `engine` in one folder and name it in `PAPER_AERO_HERE`.

## Homes and signing in

The app asks for an address the first time, and opens the home it last had after that. `--home <address>` or `PAPER_AERO_HOME` opens a home without asking or remembering anything, which only works for one that is open to this computer.

| Home | How this computer gets in |
| --- | --- |
| Open to this computer | Nothing to do |
| Has a page that lets apps in | The app opens it in the browser. You sign in there and say yes, and the browser comes back to the app |
| Has none, or signed its own certificate | Paste the link that a signed-in device makes. It works once and names the certificate to expect |

The key for a home is kept in the system's keychain: Keychain, Credential Manager or the Secret Service. Without one it is only held until the app closes. Some homes change the key each time it is used, so only one copy of the app can be open. **Forget** also ends the sign-in at the home. Addresses other than this computer have to be https. `src/access.rs` has the connection and the keys, `src/sign_in.rs` the ways in.

## Lending this computer

Under **Connections**, **Use this computer** lets the home that is open work on projects on this one. The work is done by a program of its own, `standalone/src/computer.ts`, which the app starts and stops. It has its own key, which opens nothing but that, so it can be taken off by itself. You say yes on the home's page in the browser, which asks for your passkey each time a computer is added. `src/lending.rs` runs it. **Add a project** takes any folder and puts it in the one list of projects. A git repository goes in at once. For anything else the app first shows what workers would get (`src/pages/add_folder.rs`): the projects in it, to tick, and for files that aren't in git, what is left out because it looks like a key or a backup. The home sees only the projects added here, and the program keeps its files in a folder for each home next to the app's settings. Stopping this, or **Forget**, takes them all off the home. Connect to the same home again and they are back, though one without git asks to be added again.

The app looks for the program next to itself as `paper-aero-computer`, or where `PAPER_AERO_COMPUTER` says. Without it, the page doesn't offer this. To try it while you work on the app:

```bash
(cd standalone && bun build --compile src/computer.ts --outfile ../desktop/target/debug/paper-aero-computer)
```

The Linux packages hold it (`packaging/computer.sh` builds it). It needs [bubblewrap](https://github.com/containers/bubblewrap) there to shut in a worker's commands. It isn't in the Windows ones, where nothing can do that yet.

## Work on it

```bash
cargo test && cargo clippy --all-targets && cargo fmt --check
```

Colours, type and fonts come from Transit in the Maple repo: `scripts/pull-transit.sh <maple checkout>` refreshes `src/transit_tokens.rs` and `assets/fonts/` with the web app's copies.

## Packages

`.github/workflows/desktop.yml` checks and builds all of these when `desktop/`, `core/` or `standalone/` changes, starts the Linux and Windows ones, and keeps them as artifacts of the run. On macOS it makes the app without a certificate and doesn't start it. Nothing is published. Windows SmartScreen warns before it opens the installer or the app.

| System | Files | Made by |
| --- | --- | --- |
| Linux, x86-64 | `.deb`, `.AppImage` | `packaging/linux/package.sh` |
| Windows 10 and later, x64 | portable `.zip`, installer for the current user | `packaging/windows/package.ps1` |
| macOS, this Mac's processor | `Paper Aero Desktop.app`, signed | `packaging/macos/package.sh` |

Build with `cargo build --release` from this folder first; each script says what else it needs and writes to `target/packages/`. `smoke.sh` and `smoke.ps1` next to them start the result and check that its window opens and it stays up.

- The Linux packages need glibc 2.39 (Ubuntu 24.04, Debian 13) or later, because they are built on Ubuntu 24.04, and a Vulkan driver.
- On a Mac, always open the app that `packaging/macos/package.sh` makes, not `cargo run` or a bundle signed by hand, when you sign in to a home. macOS remembers "Always Allow" for the keychain by the app's signature, and one without a certificate is a new app after every build, so it asks again. The script needs a Developer ID Application certificate and stops without one. That app is for the Mac that made it. With `--notarize` Apple checks it, and it opens on other Macs too.
- `.github/workflows/mac-app.yml` does that without your Mac, when you run it from **Actions**: it builds the app, signs it in the environment `apple-signing`, has Apple check it, and keeps the `.zip` as an artifact of the run. The top of the file names the secrets it needs.
- The icon is the web app's; `packaging/icon.sh` copies it again when that changes.
