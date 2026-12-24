# Connecting an app to a Paper Aero

How the desktop and phone apps find a Paper Aero, and how it lets them in. Whatever serves Paper Aero answers this way: the server in `standalone/`, or any app that hosts the core. The apps don't know which it is. They get an address, and everything else comes from there.

## 1. What is at an address

`GET /.well-known/paper-aero.json` answers anyone, signed in or not:

```json
{
  "version": 1,
  "page": "/",
  "api": "/api",
  "pair": "/api/pair",
  "connect": "/connect",
  "leave": "/api/leave"
}
```

| Path | What it is |
| --- | --- |
| `page` | The web app. It may load files, and send someone to sign in, elsewhere on the same address |
| `api` | Where the API of `core/` is mounted |
| `pair` | Trades a code for a key, and a used-up key for the next (step 3) |
| `connect` | The page that lets an app in (step 2). Leave it out if there is none. The app then asks for a link |
| `leave` | Ends the sign-in it is called with. Leave it out if there is none |

Each is a path on the same address and starts with exactly one `/`. An app refuses anything else, so a key never goes to another address. An app that gets a `version` it doesn't know asks to be updated.

`GET <api>/open` answers 401 when the caller has to sign in first. If it answers 200 without a key, nothing more is needed.

## 2. Letting an app in

The app makes two random strings, `state` and `proof`, keeps both, and opens this in the system's browser:

```
<connect>?name=<the device>&state=<state>&challenge=<base64url of SHA-256 of proof, no padding>&back=<where to>
```

The page signs the person in however it likes, says the device's name, and asks whether to let it in. Only a press on that page may say yes, never having opened it. Then it goes to

```
<back>?home=<this address>&code=<code>&state=<state>
```

or to `<back>?error=denied&state=<state>` after a no.

`back` is `paperaero://pair` for an app the system opens by its link, or `http://127.0.0.1:<port>/pair` for one that listens on this computer. The page refuses everything else, before it asks anything. The app ignores an answer without its own `state`.

A signed-in device can also make a link by itself, to scan or paste: `paperaero://pair?home=…&code=…`. It has no `challenge`. A home that signed its own certificate adds `print`, the certificate's SHA-256 in hex, and the app then accepts that one and no other.

A code works once and for a few minutes.

## 3. Getting a key

`POST <pair>` with JSON:

| Send | Get |
| --- | --- |
| `{ code, proof?, name }` | The home's own cookie, for an app that shows the web app |
| `{ code, proof?, name, token: true }` | `{ token, refresh? }` |
| `{ refresh }` | `{ token, refresh }` |

`proof` is needed when the code was made with a `challenge`. The app sends `token` as `Authorization: Bearer …` with each request to the API. If it came with a `refresh`, the token runs out: at a 401 the app trades the `refresh` for the next pair. A `refresh` works once, and one that is no longer good gets a 401. After any other refusal the app keeps it and tries again. Without a `refresh`, the token is good until someone removes the device.

A refusal is a 4xx with `{ error }`, a sentence the app may show.

`pair` is called without a cookie, and an app that isn't a browser may leave out `Origin`.

## 4. Leaving

`POST <leave>` with the Bearer token, or with the cookie and the home's own `Origin`, ends that sign-in and no other.

## 5. The web app inside another app

The phone app shows `page` in a web view. Its `User-Agent` is the system's own followed by `PaperAero/<version> (iPhone)`, so look for `PaperAero/` anywhere in it. Other apps send `PaperAero/<version> (<system>)` alone. For a page shown this way:

- It leaves out navigation that belongs to the app around it.
- When its sign-in has ended it goes to `paperaero://connect` instead of asking for a sign-in there, because a passkey can't be used in a web view. The app then starts at step 2.
- A link to `paperaero://homes` opens the app's list of homes.
