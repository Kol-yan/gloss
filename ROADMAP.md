# Roadmap

What we want to improve next, in rough order. Each item says what a user
should be able to do and how we know it is done. The list is a direction, not a
promise of dates.

## 1. The extension and the Mac app say when they are connected

**Goal.** You can always tell whether the browser extension and the macOS app
are connected to your gloss workspace, and what happens when the app quits or
the connection drops.

**Done when.** Both show a clear connected, disconnected or reconnecting state;
quitting the Mac app stops everything it started and leaves no background
process; the extension keeps its local checks working while the app is away and
says so in plain words.

## 2. Applying a correction never disturbs your writing

**Goal.** Applying a suggestion in a rich-text editor or a web page field keeps
your focus, your cursor position and your undo history.

**Done when.** In a set of common editors (plain inputs, text areas and
rich-text fields), applying and dismissing suggestions leaves the cursor where
it was, and one undo step restores the earlier text. Underlines stay on the
right word after the text changes.

## 3. A full vocabulary practice cycle from the keyboard

**Goal.** You can finish a whole practice round without the mouse, skip a task
without it counting against you, and meet a skipped word again later.

**Done when.** Every exercise can be answered, hinted, skipped and confirmed
with the keyboard; a skip is stored as a skip rather than a miss; skipped words
return in a later round; a spoken task also offers a way to type the answer.

## 4. Upgrades keep your settings and progress

**Goal.** Updating the web app, the extension or the Mac app never loses your
settings, saved words or learning progress.

**Done when.** Upgrading from the previous release keeps provider settings,
saved words, practice history and word status, checked by an automated
migration test; the Mac app does not keep old copies of its engine after an
update.

## 5. Signed downloads and a browser store listing

**Goal.** You can install gloss without building it: a signed and notarized
macOS download and a listing in the Chrome Web Store.

**Done when.** A tagged release attaches the signed macOS disk image and the
extension package, opening the download on a clean Mac raises no security
warning, and the store listing passes review.
