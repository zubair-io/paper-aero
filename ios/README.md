# Paper Aero for iPhone and iPad

The same screens as in the browser, in an app of its own. It opens either of these, and remembers both:

- **Just Maple.** The Chat on a Just Maple server, so it's the same conversation as there. You sign in with your passkey in the system's own browser sheet, then approve the phone.
- **A computer of yours** that runs `standalone/`. Open Paper Aero there, then **Devices**, then **Show the code**, and point the phone's camera at it.

To switch, press **Switch** at the top of the conversation, on a home that is new enough to show it.

## Let a phone in to your computer

Set `PHONES_AT` in `standalone/.env` to this computer's name on your network with a port of its own, such as `https://my-mac.local:8788`, and start Paper Aero again.

- That address only answers devices that were let in. The one without sign-in, at `localhost`, still can't be reached from outside.
- A code works once, for five minutes, and only a device that's already in can make one.
- Paper Aero makes its own certificate. The code carries its fingerprint, and the app accepts no other certificate there.
- A phone that came in with a code can't connect models or plug-ins, and can't let others in.
- Signing it out under Devices works at once.

It works while the phone can reach the computer: on the same network, or over a VPN to it. A home with an `https://` `ORIGIN` needs none of this, and shows a code for its own address.

## Build it

You need Xcode 26 or later. Put your team in `Signing.local.xcconfig` (see [Signing.xcconfig](Signing.xcconfig)), open `PaperAero.xcodeproj` and run **Paper Aero** on your phone. After adding a file or changing a setting, run `ruby generate.rb`.

```bash
(cd ../web && bun install && bun run build) && ./check.sh   # unit tests, and a conversation in the simulator with a real home
```
