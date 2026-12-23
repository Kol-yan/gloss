# Changelog

Changes to the gloss website and server. The browser extension and the
desktop app have their own changelogs in
[extension/CHANGELOG.md](extension/CHANGELOG.md) and
[desktop/CHANGELOG.md](desktop/CHANGELOG.md).

## 0.1.0-alpha.1

The first alpha. You run gloss on your own computer or server, or inside the
Mac app; [gloss.li](https://gloss.li) has the downloads and install steps.

### Features

* **Editor.** Write in English and get spelling, grammar and punctuation checks
  on your device, without an account or a key.
* **AI checks.** With a model provider connected, changed sentences are checked
  after a short pause. Press **Check with AI** to ask for a check yourself.
* **Dictation in the editor.** Speak instead of typing. Punctuation is added
  and fillers are dropped, but your own words are kept.
* **My words.** Save words and phrases from your own writing. See what each
  one means, how it sounds, how well you know it and which come **Next up**.
* **Practice.** Short rounds that move from recognizing a word to recalling it
  from memory, with hints when you need them. Words come back after 1, 3, 7
  and 14 days.
* **Active words.** A word becomes Active only after you use it yourself on two
  days, at least three days apart. Accepted suggestions do not count.
* **Getting started.** Pick your English level (A2 to C1), take a short word
  check and choose a language for translations.
* **Your own AI key.** Add your OpenRouter key in **Settings**, or set provider
  keys on your server.
* **Forget my texts.** Delete stored writing checks and suggestions in
  **Settings**.
* **Self-hosting.** Build one Docker image with a SQLite database, daily and
  period spend caps, and optional Telegram alerts as spending nears the cap.
