# <img src="brand/gloss-mark.svg" alt="" width="40" height="40" align="absmiddle"> gloss

**Write it right. Then make the words your own.**

gloss checks spelling and grammar wherever you write, in the browser and in Mac apps,
and turns your speech into clean text. If you are learning the language, it also saves
words from your own writing and brings them back until you use them yourself.

Free grammar checks on your device · Open source · Your own AI key or a local model

<img src="docs/screenshots/check.png" alt="An email in the browser: four mistakes are underlined, and a small card offers have instead of has" width="830">

## What it does

**Checks your writing.** Spelling, grammar and punctuation are checked on your device,
without a key or an account. AI suggests clearer wording and can check six more
languages. Code, logs, tables and quoted emails are left alone.

**Takes dictation on the Mac.** Hold a key, speak, and clean text lands where you were
typing. Choose how it is edited: Clean up, Fix grammar, Rephrase or Custom. Dictation
needs a key for speech, and editing a model for text.

<img src="public/landing/tile-dictate.png" alt="The dictation bar: the words as you say them, the time and the sound level" width="380">

**Helps you learn, if you want.** In short rounds you recognize a saved word, recall it,
then use it in your own sentence. It becomes Active after you use it yourself twice, at
least 3 days apart. Practice needs a model for text.

<img src="docs/screenshots/practice.png" alt="A practice card marked Almost: what was right, what to fix, then the word with its meaning, sound and an example" width="830">

<img src="docs/screenshots/my-words.png" alt="My words: what to learn next, what it means, why, how it sounds and how often you have used it yourself" width="830">

## Install

Get the Mac app and the Chrome extension on the [install page](https://gloss.li/install).
[Updating, removing, troubleshooting](docs/help.md) is on its own page.

| Part | Status |
|---|---|
| [Mac app](desktop/README.md) | Early alpha for Apple silicon, macOS 13.5 or later. |
| [Browser extension](extension/README.md) | Early alpha for Chrome and other Chromium browsers. Firefox 140 or newer is a preview you build yourself. |
| Web app | The editor and practice inside the Mac app. You can also run it from source; gloss.li does not host it. |

## Run it locally

You need [Node 26](https://nodejs.org) and a POSIX shell.

```bash
git clone https://github.com/Kol-yan/gloss.git
cd gloss
npm ci
GLOSS_LOCAL_GUEST_ACCESS=true GLOSSY_PUBLIC_URL=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000
```

Open <http://127.0.0.1:3000/editor>. This setup signs in anyone who can reach it:
never put it behind a proxy or tunnel.

### Which key to take

Spelling and basic grammar checks need no key. AI checks and practice need a key for
text or a [local model](docs/models.md#local-models); dictation needs a key for speech.
One key can do both:

- **[OpenRouter](https://openrouter.ai/settings/keys):** for checking text every day. Paid
  by use. Our pick there, Muse Ember 1.1, costs little.
- **[Groq](https://console.groq.com/keys):** free, no card. Good for dictation after you
  stop speaking and for trying AI checks. The daily limit is small.
- **[Soniox](https://console.soniox.com):** live dictation, paid by use, beside a text key.

[Providers and keys](docs/providers.md) compares them all: what's free, which languages
they list and what they do with your data.

In the Mac app, add the key under **Settings → Providers**; it is kept in the macOS
Keychain. When you run the web app from source, paste an OpenRouter key in **Settings**;
it stays in your browser.
[docs/models.md](docs/models.md) says which model does which job. To try the
screens with simulated answers, see [development](docs/development.md#simulated-answers).

### Use a local model

It needs no key and costs nothing per request. A cloud model in Ollama is not local:
your text leaves your computer.

1. Install [Ollama](https://ollama.com/download) and run `ollama pull gemma4`, or load
   a model in [LM Studio](https://lmstudio.ai) and start its server.
2. In the Mac app, open **Settings → Providers → More text providers → Local
   model** and press **Connect**. When you run gloss from source, see
   [local models in development](docs/development.md#local-models).

## Browser extension

To build it yourself, run `npm ci`, then build into an empty folder:

```bash
GLOSS_EXTENSION_PACKAGE_OUT="$HOME/gloss-extension" npm run extension:package
```

Load that folder as the [install page](https://gloss.li/install#extension) shows. For
Firefox, see the [extension guide](extension/README.md#install).

AI suggestions and My words need the Mac app running.

## Mac app

To build it yourself, follow the [build guide](desktop/README.md#run-it-on-macos).

## How it is built

- **Web app and server:** Next.js, TypeScript and SQLite (`node:sqlite`).
- **Local checks:** the [Harper](https://writewithharper.com) grammar checker.
- **Mac app:** Rust and Tauri.
- **Extension:** Manifest V3, no framework.

Read more: [architecture and privacy rules](ARCHITECTURE.md),
[how a word becomes active](docs/learning-loop.md),
[development](docs/development.md) and the [roadmap](ROADMAP.md).

The checks need no keys:

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

Each product has its own version and changelog: [web](CHANGELOG.md),
[extension](extension/CHANGELOG.md) and [Mac app](desktop/CHANGELOG.md).

## License

[Apache License 2.0](LICENSE). Third-party packages keep their own licenses,
listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
