# <img src="brand/gloss-mark.svg" alt="" width="40" height="40" align="absmiddle"> gloss

**Write it right. Then make the words your own.**

gloss helps anyone who writes. It checks spelling and grammar wherever you write,
in the browser and in Mac apps, and turns your speech into clean text. If you want
to learn the language too, the same program does it with your own words: it saves
the wording worth learning and brings it back until you use it yourself.

Free grammar checks on your device · Open source · Your own AI key or a local model

<img src="docs/screenshots/check.png" alt="An email in the browser: four mistakes are underlined, and a small card offers have instead of has" width="830">

## What it does

**Checks your writing.** Spelling, grammar and punctuation are checked on your
device, without a key or an account. AI also finds what the local checker misses
and suggests more precise wording. It can check six languages besides English.
Code, logs, tables and quoted emails are left alone.

**Takes dictation.** In the Mac app, hold a key, speak, and clean text lands where
you were typing.

<img src="public/landing/tile-dictate.png" alt="The dictation bar: the words as you say them, the time and the sound level" width="380">

**Helps you learn, if you want.** Save words from your writing. In short practice
rounds you recognize a word, recall it, then use it in your own sentence.

<img src="docs/screenshots/practice.png" alt="A practice card marked Almost: what was right, what to fix, then the word with its meaning, sound and an example" width="830">

A word becomes Active only after you use it yourself twice, at least 3 days apart.

<img src="docs/screenshots/my-words.png" alt="My words: what to learn next, what it means, why, how it sounds and how often you have used it yourself" width="830">

## Status

| Part | Status |
|---|---|
| Web app | Works on your own computer or server. [gloss.li](https://gloss.li) shows the project and the downloads; it does not host the editor. |
| [Browser extension](extension/README.md) | Early alpha for Chrome and other Chromium browsers, loaded by hand. Firefox 140 or newer is an unsigned preview. Not in the stores yet. |
| [Mac app](desktop/README.md) | Early alpha for Apple silicon (M1 or newer), macOS 13.5 or later. Not signed with an Apple Developer ID yet, so the first launch takes one extra step. |

Published builds are in [GitHub Releases](https://github.com/Kol-yan/gloss/releases),
and the [install page](https://gloss.li/install) shows the steps.

## Run it locally

You need [Node 26](https://nodejs.org) and a POSIX shell.

```bash
git clone https://github.com/Kol-yan/gloss.git
cd gloss
npm ci
GLOSS_LOCAL_GUEST_ACCESS=true GLOSSY_PUBLIC_URL=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000
```

Open <http://127.0.0.1:3000/editor> and type a sentence with a mistake. The local
checks need no key. This setup signs in anyone who can reach it: never put it
behind a proxy or tunnel.

### Try practice without a key

To look around first, restart the server with simulated answers. Nothing is sent to
a provider:

```bash
GLOSSY_MODEL_MOCK=true GLOSSY_MODEL_MOCK_CLEAN=true META_API_KEY=simulated OPENROUTER_API_KEY="$(node -e 'console.log("sk-or-v1-" + "x".repeat(16))')" GLOSS_LOCAL_GUEST_ACCESS=true GLOSSY_PUBLIC_URL=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000
```

Open <http://127.0.0.1:3000/practice>, answer the short word check and start.

### Use your own key

**AI checks and practice need a model**: a provider's, which charges you for use, or
[a local one](#use-a-local-model).

- **Web app:** paste an [OpenRouter](https://openrouter.ai/settings/keys) key in
  **Settings**. It stays in your browser and passes through your server with each
  request. This one key covers a whole practice round.
- **Mac app:** add a key in **Settings → Providers**. It is kept in the macOS
  Keychain.
- **A server for several people:** set the key once in its environment, with a
  daily spending limit. See [SELF_HOSTING.md](SELF_HOSTING.md).

[docs/models.md](docs/models.md) says which model does which job.

### Use a local model

A model that runs on your own computer needs no key and costs nothing per request.
With a cloud model in Ollama, your text leaves your computer.

1. Install [Ollama](https://ollama.com/download) and run `ollama pull gemma4`, or load
   a model in [LM Studio](https://lmstudio.ai) and start its server.
2. In the Mac app, open **Settings → Providers → More text providers → Local
   model** and press **Connect**. On your own server, start gloss with
   `GLOSS_LOCAL_MODEL_ADDRESSES=http://127.0.0.1:11434/v1` (LM Studio: port 1234),
   then open **Settings → More: use a local model**.

How well it works depends on the model; we have not [measured](docs/models.md#local-models) it.

## Browser extension

The [install page](https://gloss.li/install#extension) has the download and the steps.
To build it yourself, run `npm ci`, then build into an empty folder:

```bash
GLOSS_EXTENSION_PACKAGE_OUT="$HOME/gloss-extension" npm run extension:package
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select `gloss-extension` in your home folder.
3. Click into a text field on any site and type. Local checks work at once.

AI suggestions and My words need the Mac app running, or
[your own server](extension/README.md#set-up). See [privacy](extension/README.md#privacy).

## Mac app

The [install page](https://gloss.li/install#mac) has the download, the first launch,
updates and removal. To build it yourself, follow the
[build guide](desktop/README.md#run-it-on-macos). The app keeps your words
on the Mac. It needs access to your apps (Accessibility in macOS) for checks in other
apps, and the microphone for dictation.

## How it is built

- **Web app and server:** Next.js, TypeScript and SQLite (`node:sqlite`).
- **Local checks:** the [Harper](https://writewithharper.com) grammar checker.
- **Mac app:** Rust and Tauri.
- **Extension:** Manifest V3, no framework.

Read more: [architecture, privacy and budget rules](ARCHITECTURE.md),
[how a word becomes active](docs/learning-loop.md) and
[development](docs/development.md).

Run the checks before a change. They need no keys:

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

Each product has its own version and changelog: [web](CHANGELOG.md),
[extension](extension/CHANGELOG.md) and [Mac app](desktop/CHANGELOG.md).

## What's next

[ROADMAP.md](ROADMAP.md) shows what we plan to add.

## License

[AGPL-3.0-only](LICENSE). If you run a modified version for other people over a
network, you must offer them its source. Third-party packages keep their own
licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
