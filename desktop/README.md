# gloss desktop

Status: early alpha for Macs with Apple silicon (M1 or newer).

A menu-bar app that brings gloss to the other apps on your Mac:

- **Check selected text.** Select text anywhere and press **⌃⌥G**
  (Control+Option+G). A small panel shows the suggestions; **Apply** pastes the corrected text over
  your selection.
- **Dictionary.** Words gloss must not mark, on this Mac and in your browser:
  **Settings → Dictionary**, or **Add to dictionary** on a spelling fix.
- **Appearance.** System, Light or Dark for every window, and for Practice in
  the browser (**Settings → General**).
- **Push-to-talk dictation.** With a key for speech, hold the **right Command**
  key (`⌘` on the right of the keyboard), speak, and let go. The edited text is pasted where you are
  typing: **Clean up** adds punctuation and drops fillers, **Fix grammar** also
  corrects grammar, **Rephrase** smooths the wording and **Custom** follows your
  instructions (**Settings → Dictation**). Editing turns on when there is a text
  model from a provider; without one your words are pasted as you said them.
  A quick tap starts hands-free recording; tap again to stop. Recordings end at
  15 minutes by default; choose 5, 15 or 30 minutes under
  **Settings → Shortcuts**.
- **Check as you type.** While you type in another app, gloss checks after a
  short pause and shows a small badge with the number of mistakes beside the
  field; a blue dot on it means that only advice waits. Click it to open the
  suggestions and apply them in place; **See more** on the card under a word
  opens the whole list on the same suggestion. Where the
  app tells the place of its words, they are underlined too, on every line a
  fix covers. When the place is not certain (a very large document, or an
  editor that reports another text than it shows), only the badge stays.
- **Settings** with the two shortcuts, the permission status, the
  "Check as I type" switch and the local engine address. The app starts its
  own server and uses one learner stored on this computer. **⌘,** or opening
  gloss again from Applications brings Settings to the front.
- **Open at login** is off until you turn it on. macOS keeps the choice, so
  turning it off in **System Settings → General → Login Items** counts too. It
  needs macOS 13 and the app in a fixed place, such as Applications.
- **New versions** are only announced: a line in Settings and a row in the menu
  open the download page, and you install the version yourself.
- **Help** and **Report a problem** are in the menu bar icon and in Settings.
  The report form opens on GitHub with only the product and version filled in.

The app is built with [Tauri 2](https://tauri.app): a Rust core with small web
views plus the standalone Next.js server and a checksum-verified Node runtime.
The database, writable server copy and live engine address file live in the
operating system's application-data folder, outside the signed app bundle.
Every build has its own server copy of about 100 MB. Once the new server
answers, the copies of earlier builds are deleted, except one that a running
process still uses. A server left behind by a crash is stopped at the next
start, before the new one opens the database.
Before an update changes the database, the app keeps a copy beside it; see
[Restore a backup on a Mac](../docs/restore-a-backup.md).

## Run it on macOS

You need macOS 13.5 or later, the Xcode command line tools
(`xcode-select --install`), [Rust](https://rustup.rs) and Node.js 26.

1. **Install dependencies** from the repository root and the desktop folder:

   ```bash
   npm ci
   cd desktop
   npm ci
   ```

2. **Start the desktop app** in development mode:

   ```bash
   APPLE_SIGNING_IDENTITY="-" npm run tauri dev
   ```

   The `-` signs the build for this Mac only. Leave it out if you sign with your
   own certificate.

   Tauri builds today's standalone server, stages a matching official Node
   runtime, verifies its published SHA-256 checksum, strips macOS debug symbols
   and signs the embedded native files, then starts the engine on loopback. No
   separate server process or terminal stays open. The settings
   window opens after the engine answers its health check.

3. **Connect the extension on this computer.** With its default server
   setting, the extension connects to the installed Mac app automatically. A
   development build started with `tauri dev` does not run from an app bundle,
   so it leaves the browsers alone; use a [bundle](#build-a-bundle) to try the
   connection. See the [extension setup guide](../extension/README.md#set-up).

4. **Let gloss work in your apps.** On the first launch a window lists the
   steps, opens System Settings and moves on by itself once access is given;
   then it offers a sentence with one mistake to try, shows the menu bar icon,
   opens the same sentence in a new TextEdit document and, once a speech model
   is set up, takes the first dictated words. Every step can be skipped. On macOS 27.3 and newer
   choose **Override System Protections** in **System & App Protection
   Override**: with **Choose Apps**, the dictation key and pasting may not
   work. On older versions turn gloss on under **Accessibility**. The
   development process may appear under the terminal instead.

5. **Try it.** Select a sentence in any app, for example *He go to school
   yesterday.* in TextEdit or Notes, and press **⌃⌥G**. In the panel, tick the
   changes you want and choose **Apply** (or press **⌘↩**). **Copy** puts the
   corrected text on the clipboard instead; **Esc** closes the panel and returns
   you to your app.

6. **Dictate.** Click into a text field and tap the **right Command** key to
   start or stop, or hold it while speaking and let go to finish. macOS asks
   for microphone access the first time; recording starts after you answer.

The engine starts with a clean environment. It does not load provider
keys from `.env.local` or the build terminal. Spelling and basic grammar checks
work without one. Add a provider in the app for AI checks, dictation and
practice. macOS Keychain stores provider keys.

### Build a bundle

```bash
cd desktop
APPLE_SIGNING_IDENTITY="-" npm run tauri build -- --bundles app,dmg
```

The app and disk image are in `src-tauri/target/<native-target>/release/bundle/`.
Build on the target architecture. The bundled Node runtime and native server
modules match that architecture; a universal macOS app is not produced.
Published releases are built for Apple silicon (M1 or newer) only.

### Use the build from GitHub Actions

The **Desktop app (macOS)** workflow (`.github/workflows/desktop-macos.yml`)
builds for Apple silicon and can be started by hand.
Download `gloss-macos-arm64` from the run, unzip it
and move `gloss.app` to **Applications**.

Without signing secrets the build is ad-hoc signed: see
[macOS does not open the app](../docs/help.md#macos-does-not-open-the-app), and
after installing a new build give gloss access to your apps again (**General →
Access to your apps**). Without
`APPLE_SIGNING_IDENTITY`, a local build looks for a certificate named
`Gloss Local Signing`; create one in Keychain Access to keep the Accessibility
permission between builds. To sign and
notarize public releases instead, add the
repository secrets `APPLE_CERTIFICATE` (base64 `.p12`),
`APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`,
`APPLE_PASSWORD` (an app-specific password) and `APPLE_TEAM_ID`.

## Workspace and permissions

The desktop app creates one stable local learner in the embedded server's
app-data database. Each computer has its own learner; the app does not create
an account, and gloss sets no daily limits or spending caps: your provider does.

- On first launch it calls the embedded local-session route and keeps the
  session cookie the server sets in memory and a user-only session file in the
  app config directory. Repeated launches use the same learner.
- A stored session is reused. Only a server refusal of that session starts a
  replacement session; the local learner and saved work stay on this computer.
- **Check as I type** is on by default and can be switched off in Settings.

Assets the app needs from macOS settings:

- **Accessibility** (**System & App Protection Override** on macOS 27.3 and
  newer): read the selection and paste the corrected text back, and
  notice the dictation key.
- **Microphone**: dictation.

### Browser extension

While it runs, the app keeps one small file for each browser it finds: Chrome,
Chromium, Edge, Brave, Arc, Dia, Vivaldi and Firefox. The file names the helper
`gloss-browser-link` inside the app and the ID of the gloss extension, and the
browser starts the helper for no other extension
([native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)).
The app corrects the file when it was moved, needs no password and touches no
other file there. The helper passes messages between the extension and the app
over a socket in the app's folder that only your user can open; the app also
checks that a browser started its own helper. It keeps nothing on disk, does
not start the app or keep it running, and ends with the browser.

While the extension works in a browser, the app stays out of that browser's
fields. When the extension is not connected, or has shown no sign of work for
ten minutes, the app checks the browser itself, like any other program. It steps
back as soon as the extension checks something or marks the focused field.

The extension asks port 47931 on this computer whether the app runs, for example
before it opens the app's settings. The answer gives no access to anything.

[Remove gloss](#remove-gloss) says how to delete these files.

The local engine accepts only loopback traffic. Provider keys are not bundled
or inherited.

## Remove gloss

Follow [Remove](../docs/help.md#remove). Quitting the app stops the local engine; the
helper of a browser that is still open ends within a few seconds after the app is gone.
A browser file that stays behind does nothing: there is no program to start.

## Privacy

- The local session token is stored in `guest-sessions.json` in the
  app config directory, atomically replaced with Unix permissions `0600`.
  Provider keys are stored separately in Keychain.
  If the file cannot be saved, the workspace lasts only until the app quits.
- The gloss extension gets the address and session of the local engine only
  through the browser, over the [link above](#browser-extension), and keeps them in
  memory. No page address or text passes over the link.
- With **Check as I type** enabled, the text of the focused field goes to
  the engine on this Mac after a typing pause. For AI checks the engine sends
  sentences to the model you chose for Writing. The check shortcut sends the
  selected text. Applied suggestions are recorded as accepted, as in the web editor.
- To read a selection that an app does not expose through Accessibility, gloss
  sends Copy, reads the clipboard and puts your previous clipboard back. To
  insert text it does the same with Paste. On macOS every representation on
  the clipboard (text, rich text, images, files) is restored, and the temporary
  text is marked so clipboard history tools skip it.
- Audio is recorded only while dictation runs, kept in memory, sent through
  the engine to your speech provider and never written to disk.
- With **Keep dictation history** on, the original and the inserted text stay on
  this Mac; **Forget my texts** deletes them.
- Once a day, while **Check for updates** is on, the Mac app asks GitHub for the
  public list of gloss releases. The request carries no version, account or
  text; like every website, GitHub sees your network address.
- Logs (in the app's log folder and the terminal) never contain selected text,
  transcripts or tokens. They do name the apps gloss works in, so look before
  you share them. **Settings → General → Advanced → Logs** opens the folder.

## How it works

```text
desktop/
├── settings.html, panel.html, badge.html  the three windows (Vite + TypeScript, no framework)
├── src/                          window code; bridge.ts wraps window.__TAURI__
└── src-tauri/
    ├── tauri.conf.json           windows, bundle, CSP
    ├── Info.plist                microphone purpose, no Dock icon
    ├── app_commands.rs           every command the windows can call
    ├── capabilities/             what each window may call, one file per window
    └── src/
        ├── lib.rs                plugins, tray, shortcuts, window events
        ├── api.rs                gloss API client (mirrors src/shared/contracts.ts)
        ├── check.rs              selection → /api/proofread → panel → paste
        ├── dictation.rs          push-to-talk state machine → /api/speech/dictate
        ├── selection.rs          read the selection, paste text, restore the clipboard
        ├── platform/             operating-system services behind small traits
        │   ├── mod.rs            Platform and Clipboard traits
        │   ├── macos.rs          Accessibility API, Quartz events, NSPasteboard
        │   └── portable.rs       Windows and Linux: clipboard copy and paste
        ├── audio.rs, wav.rs      microphone capture and the WAV the server accepts
        ├── text.rs               NFC normalization and UTF-16 ranges, as in src/lib/text
        ├── credentials.rs        session tokens in a user-only file
        ├── settings.rs           settings file and server address rules
        ├── shortcuts.rs          global shortcuts and their labels
        ├── browser_link/         the link to the browser extension and its browser files
        ├── browser_ownership.rs, browser_peer.rs  which browsers the extension looks after
        ├── bin/                  the small helper a browser starts for the extension
        ├── tray.rs, windows.rs   menu-bar icon and window placement
        ├── updates.rs            the daily look for a newer version
        ├── login_item.rs         Open at login, kept by macOS
        ├── terminals.rs          terminal programs that start on the Block list
        ├── app_choice.rs         an app picked from its folder for the Block list
        ├── app_links.rs          help, the problem form, the download page, the logs
        └── state.rs, commands.rs app state and the commands the windows call
```

- **Checking.** The selection is normalized like the web editor does (NFC,
  `\n` line endings) and sent to `POST /api/proofread` (at most 6,000 UTF-16
  units, like the editor). Suggestions carry UTF-16 ranges; the Rust core
  applies only edits whose original fragment still matches, never overlapping
  ones, and never chooses an edit flagged as changing the meaning. Before
  pasting, the app returns focus to the app you came from and, where the
  Accessibility API can tell, checks that the same text is still selected.
- **Dictation without a key.** With the **Dictation** switch off in
  **Settings → General** (or **Off** in **Settings → Shortcuts**) no key is
  watched, and the microphone is not asked for until you choose **Start
  dictation** in the menu. Switching it on gives back the key you had. Keys are
  changed only in **Settings → Shortcuts**.
- **Block list.** gloss stays off in the apps on **Settings → Block list**. The
  list keeps the name macOS shows for a running app, which can differ from the
  name of its file; **Choose another app…** reads that name from the app itself
  (`app_choice.rs`). Terminal programs are put on the list once
  (`terminals.rs`); one you take off stays off the list. Dictation works in all
  of them.
- **Large texts.** More than 2000 characters that were not typed (a paste, an
  opened document) are checked on this Mac only, until you press **Check with
  AI** in the suggestion window.
- **Dictation.** The default microphone is recorded at its own rate, mixed
  to mono, resampled to 16 kHz and sent to `POST /api/speech/dictate`, the
  route that edits the transcript in the chosen style. (`/api/speech/transcribe` is
  the practice route: it needs a practice attempt and returns the raw
  transcript.) Silence is caught before upload; macOS delivers silence while
  microphone access is denied.
- **Window permissions.** A window can call only the commands its file in
  `capabilities/` allows; Tauri refuses everything else. Provider keys,
  learning data and preferences belong to the settings window alone. A new
  command is added to `app_commands.rs`, to `generate_handler!` in `lib.rs`
  and to the file of each window that calls it.
  `tests/desktop-window-commands.test.ts` fails when these lists and the
  window code differ.
- **Other platforms.** Only the macOS app is built and released; Windows and
  Linux are on the [roadmap](../ROADMAP.md). The code keeps them apart:
  `Platform` covers focus tracking, reading the selection,
  sending Copy and Paste, the clipboard and permissions. macOS implements all
  of it natively. The untested fallback for Windows and Linux is portable (clipboard copy
  and paste through synthesized Ctrl+C and Ctrl+V, plain text only); their
  native implementations (UI Automation, AT-SPI, foreground-window tracking)
  can replace it piece by piece. Linux needs an X11 session or XWayland for
  global shortcuts and synthesized keys.

## Development

```bash
cd desktop
npm install
npm run build                # type-check and build the three windows
cd src-tauri
cargo test                   # unit tests
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

`npm run tauri dev` runs the app with the Vite dev server; `npm run tauri
build` makes a release bundle for the current platform.

On Linux, Tauri needs the WebKitGTK development packages; on Debian or
Ubuntu:

```bash
sudo apt install libwebkit2gtk-4.1-dev build-essential libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libasound2-dev
```

The repository's root checks (`npm run lint`, `npm run typecheck`) include the
TypeScript in `desktop/src`, which is why it uses no npm runtime packages. After
a local desktop build, the root lint also reports warnings for a file Tauri
generates under `desktop/src-tauri/target`; `cargo clean` removes it.


### Debug loopback helper

Debug builds enable the loopback helper only when the app config directory
contains `test-hook.json` with a `token` field containing a freshly generated
32-byte random token as 64 hexadecimal digits. Generate it locally with a
cryptographic random generator. Send the token in the `X-Gloss-Test-Token`
header for each request to `127.0.0.1:4211`. Requests with an `Origin`
header are refused, including requests with a valid token. The helper is
excluded from release builds, and no window can call its simulations. Remove
the marker when finished.
