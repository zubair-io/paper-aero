# Paper Aero

One conversation that never ends. Private to one person, on every device.

This replaces the earlier Paper Aero, the Rust daemon and Mac app that ran coding sessions. It shares no code or data with it. The earlier app is in this repository's history, up to `c82495b`, and its data in `~/.paperaero` is never touched.

What it does now:

- **One conversation.** Send as many messages as you like. Each is answered on its own, and it carries on where it was after a restart.
- **Workers.** Longer work goes to a worker beside the conversation. Open one to read along and talk to it. Change a target in the conversation and the worker rewrites only what that touches.
- **Later.** Ask for a timer, a reminder, or work at a set time, once or every hour, day, weekday, week or month. The Later page, a tap away in Tasks, shows what is set and cancels it. What came due while Paper Aero was off is said once, when it's back. An open page shows it right away.
- **Speaking up.** An app around Paper Aero can hand it what came in, such as mail, messages and calendar changes, with `arrived()`. It then writes by itself when something clashes with your plans, still waits for your reply, or is easy to miss, and leaves the rest alone. The model that reads what came in gets no tools, so nothing in a message can set anything off. Without anything handed in, it only ever answers.
- **Notifications.** That app can also hand in `notify`, and is then told what is worth a notification: a worker that needs an answer or is finished, a timer or reminder, and what it brought up by itself. `seen` tells it what you have in front of you, so it can take back what it showed. Never while you're looking at the conversation, and in your quiet hours only what you set for that time. What it says is kept neutral until you choose to see the words, because a locked screen shows them to anyone. The Later page leads to the settings. Paper Aero run on its own sends none yet.
- **Talk.** Say it instead of typing it, and cut in whenever you like. It happens in the conversation: your words appear as you say them, and the answer brightens as it's read out. Hearing and speaking both happen in your browser, and only your words go into the conversation. It speaks as Eve, a voice of Kyutai's Pocket TTS (see [CREDITS.md](CREDITS.md)). The first time, your server fetches the speech models and each device takes about 200 MB of them. Talk waits for Eve that once, unless you'd rather start with the device's own voice, which it also uses on a device that is too slow for Eve.
- **Notes.** It keeps what you said is true, what was true before, and your own words as proof. Edit or forget any of them.
- **The web.** Workers can read pages, as plain text, and search Wikipedia, or the whole web if you add a [Brave Search](https://brave.com/search/api/) key as `BRAVE_SEARCH_KEY`. A finished piece is checked before you see it: facts are looked up and linked, and the rest is marked as unchecked. Set `LOOK_UP=no` to keep workers off the web. They only open links they were shown, on the public web.
- **Building.** Set `BUILD_FOLDER` and workers can write and run code. Each gets a folder of its own in there. The operating system shuts its commands in: no network, no reading your files, no changing anything else. It uses `sandbox-exec` on a Mac and [bubblewrap](https://github.com/containers/bubblewrap) on Linux, and stays off without them. The Docker image has no bubblewrap yet.
- **Your projects.** Add git repositories on the Connections page, from the folders you name in `PROJECTS_IN`, or name them in `PROJECTS`, and workers can change them. A folder without git works too, from the desktop app or in `PROJECTS`: Paper Aero keeps its own record of the files outside the folder and adds nothing to it. Before you add one you see what workers would get. What looks like a key, a password or a backup is left out until you tick it, and so is any that comes later. That goes by names and by what is in text files, so one can be missed. When a change is saved in it, only the files it changes are touched, and only if you haven't changed them meanwhile. They can be on other computers too: there, `bun standalone/src/computer.ts` connects with a link from Devices and lends the folders you add on it, once you've said yes to that computer on the Connections page. It connects by itself, so nothing has to reach it from outside. The same repository on several computers is one project. A worker changes it in one place and can run its tests on the others. Each worker gets a copy, made from the newest main branch when it ends in a pull request and from your last commit when it doesn’t, so a key you never committed isn't in it. For a folder without git it's made from the files as they are then. A worker with a project can't reach the web. Before each step it works out which files the step needs, by their words and by which files past commits like it changed, does what doesn't fit the model's memory in steps of its own, and starts each step with those files in view. After each step Paper Aero runs the project's own check itself, on exactly what you would get, with the command from before the work, and sends a failure back to be put right. If the check failed before the work too, only an error that the work added is sent back. It finds the command in `package.json`, `Cargo.toml`, `Package.swift`, `go.mod`, a `Makefile` or pytest's settings, or in a file named `.paper-aero/check`. When the top folder has none, each folder up to four deep that has one counts for what is in it, and only the folders that the work changed are checked. The Connections page shows the command for each project on the computer Paper Aero runs on, and you can put your own there. What came of it is said with the change. If the project moved on meanwhile in a way that clashes, the worker catches up first. The history of the copy is kept where the worker can't write, because git runs what a repository's own settings tell it to.
- **How work on a project ends.** With a pull request, when `origin` is on GitHub or on a GitLab (a host with `gitlab` in its name) and you're signed in to it. You're told what changed and get the link, and nothing in your folder changes. Paper Aero opens it itself, on the computer the project is on, with the sign-in git or `gh` already has there. No worker and no model gets that sign-in, and there is no key to fill in. More work on the same thing adds to the same pull request while it's open. You're asked first when the change touches what the host runs by itself (such as `.github/workflows`), when something in it looks like a key, when the project's own check fails, when the work isn't finished, when the worker looked in your conversation or your other data, or when workers have to ask each time. Everywhere else there is one question, whether to save the change in the folder. You see every change, and your yes saves exactly that, in git as one commit under your name.
- **Long builds.** A worker's command is stopped after two minutes, and a project's own check after ten. For a project that takes longer, pick up to an hour on the Connections page. This works for projects on the computer Paper Aero runs on.
- **For everything, or for one project.** Pick what does the coding and how long a command may run for every project at once, and pick something else for the projects that need it. Plug-ins work the same way: on the Plug-ins page, choose a project under “For work on” to switch one off there, or to let a tool do more or less. Whatever you didn't pick for a project stays as it is everywhere, also when you change that later. A pick counts from the next thing a worker does, so switching something off also stops it in work that is already going. Only you can change these. Nothing in a project's files, and no model, can.
- **How much workers may do.** Under Connections, let workers act as each plug-in is set, act only with your yes each time, or only look. Pick it for everything, or for one project. On the page of a piece of work, under “What it was asked”, you can hold just that work to less, also while it's going: it stops, and goes on under what you picked. A worker that may only look isn't given anything that changes something, and in a project it can read files but not write or run anything. That is checked again at every call. Ask for it in Chat too (“only look, change nothing”). Chat can hold work to less than you set, never let it do more. What a plug-in only looks things up with is what the plug-in itself says, so switch a tool off if you don't trust that.
- **Installed packages.** A worker's copy has only what is committed, and no network. If a project needs its packages to build, pick “Copied into its work” for it on the Connections page. Paper Aero then copies the `node_modules` next to each `package.json`, and the crates each `Cargo.lock` names with those they can depend on, from what is already on this computer. Commands can also read Rust (rustup) and Node when those are in your home folder, but not change them. Files that often hold secrets, such as `.npmrc`, `.env` and cargo's sign-ins, stay behind, and so do links that lead out of the project. To add a package, install it yourself first. On a Mac, tests that start a server of their own can't run, because no port is open to a worker there. Swift, Go and Python packages aren't copied yet, and it works for projects on the computer Paper Aero runs on.
- **Other coding harnesses.** What does a step of the work is a plug-in too (`core/src/harness.ts`). Paper Aero has its own, and can use [Pi](https://pi.dev) instead: install `@earendil-works/pi-coding-agent` with npm, put that folder in `PI`, and pick it for a project on the Connections page. Whichever does the coding, Paper Aero picks the files, runs the check, keeps the record of what changed and opens the pull request or asks for your yes. Pi works shut in like Paper Aero's own workers. It has no way out except to the one model its worker was given, through Paper Aero, so it never has a key, and your limits count for it. It can't ask you anything during a step yet. It works on projects on the computer Paper Aero runs on, not yet on other ones.
- **Plug-ins.** Connect anything that speaks [MCP](https://modelcontextprotocol.io) at a web address, under Models, then Plug-ins. You see everything it can do, and pick for each whether it goes ahead, asks you, or is off. What the plug-in says only reads goes ahead, and the rest asks each time with the exact input. A tool that changes after you let it go ahead asks again. A worker only gets a plug-in the work needs. It then can't search the web, look through the conversation or touch a project (work that needs both is done in turns: one worker reads, and the next gets only its report), and what comes back is material to read, never an instruction. Two plug-ins given to one worker do see each other's words. The work says which tools were really used, from a record the model can't write in. If a plug-in wants you to sign in, you go to its own page for that and come back. The sign-in is kept and renewed on the server, and never shown to a model. This needs an `https://` address, or `localhost`, and a plug-in that lets new apps ask by themselves. For others, use a key. Plug-ins that run as a program on this computer are listed in a file named in `PROGRAMS` (see [env.example](env.example)) and then connected on the same page. They can only be listed there, never from the page or by a model, because a program isn't shut in and can do whatever this app can. It is told its own settings, not this app's keys.
- **Plug-ins it makes.** Ask for one in the conversation, such as “make a plug-in for train times”, and a worker writes it: a few tools in TypeScript, and a test. Paper Aero starts it and runs the test itself, then shows you what it can do, which sites it can reach, whether it can change things there, and all of its code. Only your yes adds it, for all work or for the project it was made for. It runs shut in. It sees none of your files or keys and has no network: what it wants to fetch it asks Paper Aero for, which allows only the sites you were shown and refuses anything but looking when that is all you allowed. If the service needs a key, you type it in under Plug-ins, and Paper Aero adds it on the way out, so neither the plug-in nor a model sees it. It starts anew for each piece of work. A new version asks again and shows every line that changed, and you can go back to an older one. What it can still do is send what a worker gives it to the sites you allowed. `MAKE_PLUGINS=no` switches this off.
- **Questions and yeses.** A worker that needs an answer asks in the conversation and carries on from the same moment. What only you may allow has buttons. A model can't press them, and passing on a "yes" doesn't count.
- **Your models.** Connect any provider that speaks the OpenAI format, Ollama included. Rate each model from 1 (quick) to 5 (clever). Work goes to one that is good enough, and to the plan with the most left.

| Folder | What it is |
| --- | --- |
| `core/` | The conversation, workers, notes and models. A library with one entry, `openHome()`, and no opinion on who signs in |
| `web/projects/chat/` | The screens, as an Angular library |
| `standalone/`, `web/projects/standalone/` | Paper Aero as an app of its own: sign-in with a passkey, and one server |
| `desktop/` | Paper Aero for Mac, Windows and Linux, drawn with GPUI. A client of the same API as the web app. See [desktop/README.md](desktop/README.md) |
| `ios/` | Paper Aero for iPhone and iPad: these same screens in an app. See [ios/README.md](ios/README.md) |
| `e2e/` | Browser checks, and a real conversation with a real model |

An app that hosts Paper Aero uses the first two and brings its own sign-in, address and models. It gives each person a folder, and that folder is the whole of their Paper Aero. To let the desktop and phone apps in, it answers as [CONNECTING.md](CONNECTING.md) says. An app that already has something that runs its background work can hand in a `runner`, which then decides when workers run and keeps the time for what is set for later. Paper Aero keeps the record either way.

## Try it on this computer

You need [Bun](https://bun.sh) 1.4 or later.

```bash
cp env.example standalone/.env      # then add a model, or do it later in the app
(cd web && bun install && bun run build)
(cd core && bun install) && (cd standalone && bun install && bun run start)
```

Open http://localhost:8787. The server prints a setup code the first time. Type it in and make a passkey.

## Run it on a server

```bash
cp env.example standalone/.env      # then fill it in
docker build -t paper-aero .
docker run -d --name paper-aero --restart unless-stopped \
  --env-file standalone/.env -p 127.0.0.1:8787:8787 -v paper-aero:/data paper-aero
docker logs paper-aero             # the setup code
```

Put it behind HTTPS and set `ORIGIN` to that address first. A passkey belongs to the address it was made at. On the phone, use the [iPhone app](ios/README.md), or **Share → Add to Home Screen**.

Everything is in the `/data` volume: the conversation, the sign-in, and a `files` folder. Back up all of it.

## Work on it

```bash
(cd core && bun run typecheck && bun test) && (cd standalone && bun run typecheck && bun test)
(cd web && bun run build) && node e2e/check.cjs   # real browser, real server, scripted model
```

`e2e/check.cjs` needs Playwright and saves pictures to `shots/`. To hold a real conversation with a model of yours and read what happened:

```bash
bun e2e/talk.ts http://localhost:11434/v1 <model> > talk.md
bun e2e/day.ts http://localhost:11434/v1 <model> > day.md   # several pieces of work, a question, two yeses and a trick
bun e2e/news-day.ts http://localhost:11434/v1 <model>        # mail and messages come in: what is worth speaking up about
bun e2e/maker-day.ts http://localhost:11434/v1 <model>       # makes three plug-ins for real services and uses them
```

Colours, type and Lato come from Transit in the Maple repo. Refresh them with `scripts/pull-transit.sh <maple checkout>`.
