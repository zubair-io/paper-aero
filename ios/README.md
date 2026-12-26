# Paper Aero for iPhone and iPad

The same screens as in the browser, in an app of its own. It opens any Paper Aero, and remembers the ones you came in to. There are two ways in:

- **By address.** The home's own page asks you to sign in and to let the phone in. This needs an `https://` home with a certificate everyone can check.
- **With a code.** Open Paper Aero where you use it now, then **Devices**, then **Show the code**, and point the phone's camera at it.

The app only knows [how any home answers](../CONNECTING.md), and nothing about an app that has Paper Aero inside it.

To switch, press **Switch** at the top of the conversation, on a home that is new enough to show it.

## Let a phone in to your computer

Set `PHONES_AT` in `standalone/.env` to this computer's name on your network with a port of its own, such as `https://my-mac.local:8788`, and start Paper Aero again.

- That address only answers devices that were let in. The one without sign-in, at `localhost`, still can't be reached from outside.
- A code works once, for five minutes, and only a device that's already in can make one.
- Paper Aero makes its own certificate. The code carries its fingerprint, and the app accepts no other certificate there.
- A phone that came in with a code can't connect models or plug-ins, and can't let others in.
- Signing it out under Devices works at once.

It works while the phone can reach the computer: on the same network, or over a VPN to it. A home with an `https://` `ORIGIN` needs none of this.

## Build it

You need Xcode 26 or later. Put your team in `Signing.local.xcconfig` (see [Signing.xcconfig](Signing.xcconfig)), open `PaperAero.xcodeproj` and run **Paper Aero** on your phone. After adding a file or changing a setting, run `ruby generate.rb`.

```bash
(cd ../web && bun install && bun run build) && ./check.sh   # unit tests, and a conversation in the simulator with a real home
```

## The GPUI Chat

An experiment, off unless you ask for it: Chat drawn by the [desktop app](../desktop) instead of the web page. There are two steps, so a normal build needs no Rust and stays the size it was.

1. Put `GPUI_CHAT = YES` in `Signing.local.xcconfig` and build. This needs [rustup](https://rustup.rs), and the first build takes several minutes.
2. On the phone, turn on **Settings › Apps › Paper Aero › GPUI Chat**. Close Paper Aero and open it again. Turning it off brings the web screens back, with the sign-in they had.

It signs in by itself, as a device of its own, because some homes change a device's key each time it is used. It can't pick files, select part of an answer or talk yet, and VoiceOver doesn't say that its box takes text. GPUI's own iPhone support has no text selection or accessibility, so [a changed copy](../desktop/third_party/gpui_platform_ios/CHANGES.md) adds them.

`GPUI_CHAT=YES ./check.sh` turns the switch on and off in the simulator and has a conversation in between.
