# Roadmap

gloss helps anyone who writes: it checks your text wherever you write and takes dictation. If you want, it also helps you learn the language on your own words.

This page shows the direction, not dates. Each stage has a condition: when it is met, the next stage becomes the current one. Finished work moves to the changelogs.

## Now: Alpha. Everything works on a Mac

**Stage is done when** ten people outside the project have installed gloss from the release page and checked their own writing, and every problem they hit is a public issue.

### 1. Local models you can choose with confidence

**Goal.** You can already connect Ollama or LM Studio. Next, you know which model to take, and setting it up is easy.

**Done when.** A published list shows local models with their measured quality on our test texts, and a listed model is installed from Settings in a couple of clicks.

### 2. From install to a checked text without help

**Goal.** You install the Mac app and the extension and check a text without reading the source code.

**Done when.** A person who has never seen gloss gets there using only the download page.

### 3. The extension and the Mac app say when they are connected

**Goal.** You always know whether the two see each other, and what still works when they do not.

**Done when.** Both show connected, reconnecting or disconnected.

### 4. Practice without waiting and without a mouse

**Goal.** A review comes while you still remember what you wrote.

**Done when.** On a fixed set of 50 open answers, 95% of reviews arrive within 10 seconds. Every exercise can be answered, hinted and skipped from the keyboard.

## Next: Beta. Safe to install, safe to update

**Stage is done when** anyone can install gloss without a security warning, update it without losing anything, and try practice before setting up a model.

### 5. Normal downloads and automatic updates

**Goal.** You install gloss like any other app.

**Done when.** The Mac download is signed and notarized, the app updates itself, and the extension is in the Chrome Web Store and Microsoft Edge Add-ons.

### 6. Your words belong to you

**Goal.** You can take your data with you.

**Done when.** An automated test upgrades from the previous release and keeps settings, words and practice history. Settings has a backup, a restore, and a word list that opens in a spreadsheet or Anki.

### 7. Corrections never disturb your writing

**Goal.** gloss keeps your cursor and undo history, and typing feels the same with it.

**Done when.** This holds in a published list of editors and sites, checked before each release. On three heavy pages the extension adds less than 5 ms to a typical keystroke, measured in CI.

### 8. Practice before you set up a model

**Goal.** You can find out whether practice helps you first.

**Done when.** A new learner can finish the first rounds with no key and no local model.

## Then: 1.0. Something you can rely on every day

**Stage is done when** the beta has run for four weeks with no lost data and no open critical bugs.

### 9. Learning that fits your life

**Goal.** Practice follows your interests, your day and your ear.

**Done when.** You can choose topics, and they change which new words come up. "Tomorrow" means tomorrow in your time zone. Every expression has its pronunciation and sound, or says that it is unknown.

### 10. A small nudge, only if you ask

**Goal.** Learners keep going. People who only check their writing never see this.

**Done when.** You can turn on a reminder for due words, choose its time and turn it off in one step. A short weekly note shows which words you now use yourself.

### 11. Open to everyone

**Goal.** gloss works with assistive technology.

**Done when.** Checking, practice and settings work with VoiceOver and keyboard only.

## Later: gloss wherever you write

In rough order. Details come when a stage gets close.

- **Sync between your devices.** First through a folder in your own cloud storage.
- **More browsers.** A signed Firefox add-on, then Safari.
- **Windows app.** The same checks, dictation and practice as on the Mac.
- **iPhone and Android.** Practice and My words first, then a keyboard that checks as you type.
- **Linux app.** After Windows, sooner if someone wants to help build it.

## Not planned for now

- Ads, or selling learner data.
- Teaching languages other than English. gloss can check some of them already.
- Writing whole texts for you.

## What stays free

gloss is open source under AGPL-3.0. Checking, practice, your own AI keys, local models, data export and self-hosting stay free. If we ever offer something paid, it will be an optional service that costs money to run, and gloss will stay fully usable without it.

## Help shape it

Open an issue to report a problem or suggest something. The most useful reports say what you were writing, where, and what you expected to happen.
