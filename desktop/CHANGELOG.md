# Changelog

Changes to the gloss desktop app.

## 0.1.0-alpha.1

The first alpha, for Macs with Apple silicon (M1 or newer) and macOS 13.5 or
later. macOS blocks the first launch: allow it in **System Settings → Privacy &
Security → Open Anyway**.

### Features

* **Check selected text.** Select text in any app and press **⌃⌥G**. A panel
  shows the fixes; accept the ones you want and your text is replaced.
* **Check as you type.** Mistakes are underlined in supported apps, and a small
  badge shows how many there are. Turn gloss off for one app in the menu, for
  good or for an hour, or for more of them in the **Block list**.
* **Languages to check.** Add French, German, Italian, Portuguese, Russian or
  Spanish in **Settings**; languages other than English are checked by AI only.
* **Dictation.** Hold the right Command key and speak, or tap it to start and
  stop. You can choose another key in **Shortcuts**. The edited text appears
  where you are typing. Audio is never saved to disk. Dictation needs a speech
  provider.
* **Dictation editing styles.** Choose **Clean up**, **Fix grammar**,
  **Rephrase** or **Custom**, and change the prompt of each. The original text
  is kept on your Mac while **Keep dictation history** is on.
* **Practice and My words.** Open the editor, your words and practice in your
  browser from the menu bar. The menu also shows today's words.
* **No account.** The app runs its own engine on your Mac and keeps your words
  and progress there. Text goes to a model provider only for the features that
  need one.
* **Your own AI keys.** Spelling and grammar checks work without a key. For AI
  checks and practice, connect a provider and choose a model for each task,
  with a fallback for when it hits a limit; keys are stored in the macOS
  Keychain. One OpenRouter key is enough for every task.
* **Local models.** Connect Ollama or LM Studio under **Providers** and use your
  own model for checks, practice and reviewing answers, without a key or a
  charge per request.
* **Usage.** See the requests and the estimated cost of each provider this month.
* **Learning history.** Export your progress to a file and import it on another
  computer.
* **A copy before every data update.** When a new version changes how your data
  is stored, gloss copies the database first and keeps the last three copies.
