# Changelog

Changes to the gloss desktop app.

## 0.1.0-alpha.1

The first alpha, for Macs with Apple silicon (M1 or newer) and macOS 11 or
later. There is no Intel build. The app is not signed with an Apple Developer ID
yet, so macOS blocks the first launch; the
[install page](https://gloss.li/install) shows how to open it.

### Features

* **Check selected text.** Select text in any app and press **⌃⌥G**. A panel
  shows the fixes; accept the ones you want and your text is replaced.
* **Check as you type.** Mistakes are underlined in supported apps, and a small
  badge shows how many there are. Turn gloss off for one app in the menu, or
  for more of them in the **Block list**.
* **Dictation.** Hold the right Option key and speak, or tap it to start and
  stop. The cleaned-up text appears where you are typing, with your own words
  kept. Audio is never saved to disk. Dictation needs a speech provider.
* **Practice and My words.** Open the editor, your words and practice in your
  browser from the menu bar. The menu also shows today's words.
* **No account.** The app runs its own engine on your Mac and keeps your words
  and progress there. Text goes to a model provider only for the features that
  need one.
* **Your own AI keys.** Spelling and grammar checks work without a key. For AI
  checks and practice, connect a provider and choose a model for each task;
  keys are stored in the macOS Keychain.
* **Learning history.** Export your progress to a file and import it on another
  computer.
