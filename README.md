# Paper Aero

One conversation that never ends. Private to one person, on every device.

This replaces the earlier Paper Aero, the Rust daemon and Mac app that ran coding sessions. It shares no code or data with it. The earlier app is in this repository's history, up to `c82495b`, and its data in `~/.paperaero` is never touched. Programming comes back later, as something you ask for in the chat.

**Now:** step 1, a chat that never ends. Notes (step 2) and helpers (step 3) aren't built yet.

## Try it on this computer

You need [Bun](https://bun.sh) 1.4 or later.

```bash
cp env.example server/.env      # then fill in the model
(cd web && bun install && bun run build)
(cd server && bun install && bun run start)
```

Open http://localhost:8787. The server prints a setup code the first time. Type it in and make a passkey.

## Run it on a server

```bash
cp env.example server/.env      # then fill it in
docker build -t paper-aero .
docker run -d --name paper-aero --restart unless-stopped \
  --env-file server/.env -p 127.0.0.1:8787:8787 -v paper-aero:/data paper-aero
docker logs paper-aero             # the setup code
```

Put it behind HTTPS and set `ORIGIN` to that address first. A passkey belongs to the address it was made at. On the phone, use **Share → Add to Home Screen**.

Everything is in the `/data` volume: one SQLite database, and a `files` folder. Back up both.

## Work on it

```bash
(cd server && bun run typecheck && bun test)
(cd web && bun run build) && node e2e/check.cjs   # real browser, real server, scripted model
```

`e2e/check.cjs` needs Playwright and saves pictures to `shots/`.

Colours, type and Lato come from Transit in the Maple repo. Refresh them with `scripts/pull-transit.sh <maple checkout>`.
