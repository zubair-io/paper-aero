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

### Lending a computer

A program that lends a computer's folders to the home, so workers can change projects there, asks for a key of its own. It adds `&for=projects` to the address of the page, and `name` is then the computer's. Workers run commands on that computer, so the page:

- says that this is what the yes is for, and that it covers the folders picked on that computer, now or later;
- makes sure the owner is there at that moment, for instance with a passkey. Being signed in isn't enough;
- makes sure that no key and no sign-in alone can add what proves the owner, such as another passkey;
- makes a code whose key can only lend, whatever the app sends with it later.

The yes to the computer comes with that key, so nobody has to give it again on the Connections page. A home that doesn't know `for` lets the program in like any app, and the computer then waits for a yes there. A page that gets a `for` it doesn't know refuses it.

A signed-in device can also make a link by itself, to scan or paste: `paperaero://pair?home=…&code=…`. It has no `challenge`. A home that signed its own certificate adds `print`, the certificate's SHA-256 in hex, and the app then accepts that one and no other.

A code works once and for a few minutes.

## 3. Getting a key

`POST <pair>` with JSON, sent as `application/json`:

| Send | Get |
| --- | --- |
| `{ code, proof?, name }` | The home's own cookie, for an app that shows the web app |
| `{ code, proof?, name, token: true }` | `{ token, refresh? }` |
| `{ refresh }` | `{ token, refresh }` |

The program that lends a computer adds `for: "projects"` to a code. The home then gives it a key that can only lend, also when the code came from a link. Only a code made in step 2 with `for=projects` brings the yes to that computer.

A key that only lends gets `<api>/computers/me` and what is under it, and `leave`. Everything else answers 403, or 401 when the token has run out. The core sees to that when the host sets `lends` on the `Device` it hands in: `'in'` when the yes came with the key, `'asking'` when it didn't. A host that wants every computer let in on that page alone sets `mayLetIn` to false for all others. `standalone/` leaves it on: a computer connected with a link from Devices waits, and any device that signed in with a passkey can say yes to it.

`proof` is needed when the code was made with a `challenge`. The app sends `token` as `Authorization: Bearer …` with each request to the API. If it came with a `refresh`, the token runs out: at a 401 the app trades the `refresh` for the next pair. A `refresh` works once, and one that is no longer good gets a 401. After any other refusal the app keeps it and tries again. Without a `refresh`, the token is good until someone removes the device.

A refusal is a 4xx with `{ error }`, a sentence the app may show.

`pair` is called without a cookie, and an app that isn't a browser may leave out `Origin`.

### Confirming a change

A home can want its owner to be there when a change goes into a project, because being signed in isn't enough for what then runs on a computer. The host hands the core a `confirm`, and such an approval has `confirm: true`. A yes to it needs a `proof` beside it, `POST <api>/workers/<worker>/approvals/<approval>` with `{ yes: true, proof }`, and gets a 403 without one. What a `proof` is stays between the host and its own page: in `standalone/` it's an answer from a passkey that was asked for this approval and nothing else. A no needs none, and a yes that is typed in the conversation doesn't count.

An app that can't use the home's passkey opens `<page>/work/<worker>` in the system's browser, where the person reads the change and says yes. The app hears of it like of any answer.

## 4. Leaving

`POST <leave>` with the Bearer token, or with the cookie and the home's own `Origin`, ends that sign-in and no other.

## 5. The web app inside another app

The phone app shows `page` in a web view. Its `User-Agent` is the system's own followed by `PaperAero/<version> (iPhone)`, so look for `PaperAero/` anywhere in it. Other apps send `PaperAero/<version> (<system>)` alone. For a page shown this way:

- It leaves out navigation that belongs to the app around it.
- When its sign-in has ended it goes to `paperaero://connect` instead of asking for a sign-in there, because a passkey can't be used in a web view. The app then starts at step 2.
- A link to `paperaero://homes` opens the app's list of homes.
