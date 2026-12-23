# <img src="brand/gloss-mark.svg" alt="" width="40" height="40" align="absmiddle"> gloss

**Write it right. Then make the words your own.**

gloss is for people who write in English as a second language (levels A2 to C1).
It checks your writing in the browser and on the Mac, saves the wording worth
learning, and brings it back in short practice rounds until you use it yourself.

Free grammar checks on your device · Open source · Bring your own AI key

<img src="docs/screenshots/editor.png" alt="The editor: three mistakes underlined in an email, with a fix and a reason for each" width="830">

## What it does

**Checks your writing.** Grammar, spelling and punctuation are checked on your
device, without a key or an account. With a key, AI also finds what the local
checker misses and suggests more precise wording.

**Gives you practice.** You recognize a word, fill a gap, then recall it from a
situation and use it in your own sentence. Every answer gets a short review.

<img src="docs/screenshots/practice.png" alt="A practice card marked Almost: what was right, what to fix, then the word with its meaning, sound and an example" width="830">

**Tracks what you really use.** My words shows where each word is on the way from
understood to used. A word becomes Active only after you use it on your own
twice, at least three days apart. Practice answers do not count.

<img src="docs/screenshots/my-words.png" alt="My words: saved expressions with their status, pronunciation and progress" width="830">

**Takes dictation.** In the Mac app, hold a key, speak, and clean text lands where
you were typing.

## Status

| Part | Status |
|---|---|
| Web app | Works on your own computer or server. [gloss.li](https://gloss.li) shows the project and the downloads; it does not host the editor. |
| [Browser extension](extension/README.md) | Alpha for Chrome and other Chromium browsers, loaded by hand. Firefox 140 or newer is an unsigned preview. Not in the stores yet. |
| [Mac app](desktop/README.md) | Alpha for Apple silicon (M1 or newer), macOS 11 or later. Not signed by Apple yet, so the first launch takes one extra step. |

Published builds are in [GitHub Releases](https://github.com/Kol-yan/gloss/releases),
and the [install page](https://gloss.li/install) shows the steps. If a part has no
release yet, build it from source as described below.

## Run it locally

You need [Node 26](https://nodejs.org) and a POSIX shell.

```bash
git clone https://github.com/Kol-yan/gloss.git
cd gloss
npm ci
GLOSS_LOCAL_GUEST_ACCESS=true GLOSSY_PUBLIC_URL=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000
```

Open <http://127.0.0.1:3000/editor> and type a sentence with a mistake. The local
checks need no key. This setup signs in anyone who can reach it, so keep it on your
own computer and never put it behind a proxy or tunnel.

### Try practice without a key

Practice needs an AI model to write exercises and review answers. To look around
first, stop the server and start it with simulated answers. Nothing is sent to a
model provider:

```bash
GLOSSY_MODEL_MOCK=true GLOSSY_MODEL_MOCK_CLEAN=true META_API_KEY=simulated OPENROUTER_API_KEY="$(node -e 'console.log("sk-or-v1-" + "x".repeat(16))')" GLOSS_LOCAL_GUEST_ACCESS=true GLOSSY_PUBLIC_URL=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000
```

Open <http://127.0.0.1:3000/practice>, answer the short word check and start.
Simulated exercises repeat and simulated reviews are generic. This setup reviews forty
open answers a day; with your own key in Settings there is no such limit.

### Use your own key

**AI checks and practice need a key from a model provider**, and the provider
charges you for use.

- **Web app:** paste an [OpenRouter](https://openrouter.ai/settings/keys) key in
  **Settings**. It stays in your browser and passes through your server with each
  request. This one key covers a whole practice round, including answers in your own
  words.
- **Mac app:** add a key in **Settings → Providers**. It is kept in the macOS
  Keychain.
- **A server for several people:** set the key once in its environment, with a
  daily spending limit. See [SELF_HOSTING.md](SELF_HOSTING.md).

[docs/models.md](docs/models.md) says which model does which job.

## Browser extension

After `npm ci`, build the extension into an empty folder:

```bash
GLOSS_EXTENSION_PACKAGE_OUT="$HOME/gloss-extension" npm run extension:package
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select `gloss-extension` in your home folder.
3. Click into a text field on any site and type. Local checks work at once.

AI suggestions and My words need the Mac app running, or
[your own server](extension/README.md#set-up). What is sent and when is described
under [extension privacy](extension/README.md#privacy).

## Mac app

Follow the [build guide](desktop/README.md#run-it-on-macos). The app runs its own
local server and keeps your words on the Mac. macOS asks for Accessibility access
for checks in other apps, and for the microphone for dictation.

## How it is built

- **Web app and server:** Next.js, TypeScript and SQLite (`node:sqlite`).
- **Local checks:** the [Harper](https://writewithharper.com) grammar checker,
  compiled to WebAssembly.
- **Mac app:** Rust and Tauri.
- **Extension:** Manifest V3, no framework.

Read more:

- [ARCHITECTURE.md](ARCHITECTURE.md): how the parts fit together, and the privacy
  and budget rules
- [docs/learning-loop.md](docs/learning-loop.md): how a word moves from passive to
  active
- [docs/development.md](docs/development.md): settings, checks and project layout
- [docs/releasing.md](docs/releasing.md): versions and releases

Run the checks before a change. They need no keys and never call a provider:

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

Each product has its own version and changelog: [web](CHANGELOG.md),
[extension](extension/CHANGELOG.md) and [Mac app](desktop/CHANGELOG.md).

## What's next

[ROADMAP.md](ROADMAP.md) lists the planned work and how we know each item is done.

## License

[AGPL-3.0-only](LICENSE). If you run a modified version for other people over a
network, you must offer them its source. Third-party packages keep their own
licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
