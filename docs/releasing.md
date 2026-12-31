# Releasing

The website with its server (`web`), the browser extension and the Mac app
have their own versions, changelogs and tags. Their numbers may differ.

## Versions

`.release-please-manifest.json` holds the current version of each product, and
the release pull request copies it into the other files. A test checks that the
files of one product agree.

| Product | Tag | Files | What people see |
|---|---|---|---|
| Website and server | `web-v…` | `package.json` | the tag |
| Extension | `extension-v…` | `extension/manifest.json`, `extension/version.txt` | `version_name`, such as 0.1.0-alpha.1 |
| Mac app | `desktop-v…` | `desktop/package.json`, `tauri.conf.json`, `Cargo.toml` | the version in **Settings** |

Browsers and macOS accept only numbers in their own version fields, so each
release also has a **build number**: the run number of the Release workflow.
One counter serves all products and only grows.

- Extension: `version` is `0.1.0.12`, that is, the numbers plus the build.
- Mac app: `CFBundleShortVersionString` is `0.1.0`, `CFBundleVersion` is `12`.

Never rename or recreate `.github/workflows/release.yml`: its counter would
start again at 1, and browsers would treat new builds as old ones.

## Channels

| Channel | Version | For | On GitHub |
|---|---|---|---|
| alpha | `0.1.0-alpha.1` | early testers; the Mac app may be unsigned | pre-release |
| beta | `0.2.0-beta.1` | open testing; needs Apple signing and automatic updates | pre-release |
| stable | `1.0.0` | everyone | release |

`/download/mac` and `/download/extension` give the newest stable version of
their product. Until there is one, they give the newest pre-release.

## Mac app updates

The Mac app's optional update check reads the public GitHub release list. It
waits a day after a reply and at least an hour if GitHub is unreachable.
The request carries no installed version. When a newer desktop release has a
`.dmg`, gloss offers a link to its release page. Install the `.dmg` by hand
using the [Update steps](help.md#update). **Help** in the Mac app opens the
same page.

Replacing the app in Applications leaves its data and local settings in
`~/Library/Application Support/gloss.desktop` and its provider keys in the
macOS Keychain. The database's pre-migration copies and the manual restore
steps are described in [Restore a backup on a Mac](restore-a-backup.md).
The same guide explains what remains when you
[remove the Mac app](help.md#remove).

## Set up GitHub once

Do this before the first release.

1. **Settings → Environments → New environment**, named `release`. Turn on
   **Required reviewers**, add yourself and save. Without this rule the
   workflow publishes without asking. If you will start and approve releases
   yourself, leave **Prevent self-review** off. If you enable it, add a second
   reviewer before starting a release.
2. **Settings → Secrets and variables → Actions → Secrets**: add
   `RELEASE_PLEASE_TOKEN`, a fine-grained personal token for this repository
   with read and write access to **Contents**, **Pull requests** and **Issues**.
   Only the release pull request needs it.
3. Leave the variable `RELEASES_ENABLED` unset until the first alphas are out.

## The first alpha, by hand

The versions and changelogs are already in the files.

1. Check that CI is green for the commit on `main` you want to release. Check
   each version against its changelog heading.
2. **Actions → Release → Run workflow**, branch `main`, once for each tag:
   `web-v0.1.0-alpha.1`, `extension-v0.1.0-alpha.1`, `desktop-v0.1.0-alpha.1`.
3. Each run creates the tag and a draft release, attaches the downloads and
   then waits. Test the draft as described [below](#check-before-you-publish).
4. Open the run and choose **Review deployments → release → Approve and
   deploy**. The draft becomes a public pre-release.
5. When all three are out, add the repository variable `RELEASES_ENABLED` with
   the value `true`.

## Every later release

1. Release-please keeps one release pull request open with the next versions
   and changelogs. Read it and correct the wording there.
2. Merge it. The workflow tags the products that changed, builds the downloads
   and waits.
3. Test the drafts, then approve the run.
4. When there is a Chrome Web Store listing, upload the
   [store package](#the-extension-id-and-the-chrome-web-store), not the zip from
   the release.

Any `feat` or `fix` turns `alpha.1` into `alpha.2`. To choose a version
yourself, end a commit message with a `Release-As` footer:

```text
feat(extension): open the beta

Release-As: 0.2.0-beta.1
```

It applies to every product whose files the commit changes. After a stable
version, the next release is an alpha of the following patch version.

## The extension ID and the Chrome Web Store

Browsers let only extension IDs the Mac app knows connect to it: the list
`EXTENSION_IDS` in `desktop/src-tauri/src/browser_link/hosts.rs`. The zip on GitHub holds a public `key`, so
Chrome gives it the same permanent ID in every folder, and that ID is in the
list. The store refuses a package with a `key` and assigns its own ID. Build its
package from the released tag, with the build number of that release:

```bash
GLOSS_BUILD=12 npm run extension:zip -- --store
```

Before the extension is published in the store:

1. Upload the package as a draft and copy the ID the store shows.
2. Write this ID into `CHROME_STORE_ID` in two files: `hosts.rs` above and
   `extension/lib/handover.mjs`. A test fails while they differ.
3. Release the Mac app and the extension, build the store package again and
   upload it to the draft.
4. Publish the listing only when that version of the app is out. With an older
   app the browser refuses the store version of the extension.

The ID also turns on the move from a copy installed by hand. While both copies
are installed, only one checks the fields. The store copy takes over the sites
without checks, pauses, dismissed suggestions, dictionary and address, reads them
back, and then the other copy removes itself. This happens once, and only with
a hand-installed build that has the ID too: people with an older one must update
it first. To work on a local build beside the store copy, turn the store copy off
in `chrome://extensions`.

The Firefox add-on has the same ID everywhere, `gecko.id` in
`extension/manifest.json`. It is in the same file of the app as `FIREFOX_ID`.

The extension asks for the `nativeMessaging` permission since it connects this
way. The store shows its [justification](../extension/store/permissions.md) to
the reviewer. A browser may ask people who already have the extension to accept
the permission before it turns the update on.

## Firefox Add-ons

`npm run extension:source -- --verify` makes the add-on and the source archive
Mozilla asks for ([steps and texts](../extension/store/firefox.md)). CI runs it on
Ubuntu for every push.

## Check before you publish

Check the notes and download the files from each draft release.

| Product | What to look for in the draft |
|---|---|
| Website and server | Release notes and GitHub's source archives |
| Extension | `gloss-extension-<version>.zip`, `SHA256SUMS.txt` |
| Mac app (Apple silicon) | `gloss-<version>-macos-arm64.dmg`, `gloss-<version>-macos-arm64.app.zip`, `SHA256SUMS.txt` |

Keep the downloads from each draft in their own folder. Run
`shasum -a 256 -c SHA256SUMS.txt` in each folder with a checksum file. Every
download should show `OK`. The extension archive has `LICENSE` and a
`licenses/` folder alongside `manifest.json`. In the Mac app,
`Contents/Resources/engine/` has `LICENSE`, `THIRD_PARTY_NOTICES.md` and
`runtime/LICENSE`.

Use a separate macOS account on an Apple silicon Mac and a fresh Chrome
profile for the rehearsal.

1. Install the previous available build from its `.dmg`. Save a word, answer
   a practice task and change a setting. Quit gloss, install the new `.dmg`
   and choose **Replace**. Follow the [update steps](help.md#update).
2. Check the new version in **Settings** and look for the saved word, practice
   progress and changed setting.
3. Select a sentence with a mistake in TextEdit and press **⌃⌥G**.
4. Dictate a sentence into a text field.
5. Open Practice from the app and answer one task.
6. Load the unzipped extension in `chrome://extensions`. It shows the new
   version, underlines a mistake and connects to the running Mac app: the popup
   says **Connected to gloss for Mac**. Quit the app and open it again; the
   popup says so again without a click on anything else.
7. Follow the [removal steps](help.md#remove) in the test account. Confirm the
   menu bar icon and Chrome extension are gone, the engine has stopped, and the
   saved data remains if you stopped after removing the app and browser files.

After approval, check that GitHub marks the alpha as **Pre-release** and that
the install page downloads the expected Mac and Chrome files.

## After a release

The test `tests/update-from-previous-build.test.ts` opens data that the previous
build wrote. Record it again from each release. `GLOSS` is the folder of this
repository; the command runs in a second checkout, at the release tag, with the
packages installed:

```bash
npx tsx "$GLOSS/tests/fixtures/previous-build/record.ts" "$GLOSS/tests/fixtures/previous-build/data.sql"
```

If the Mac app got a new setting, add it to `settings.json` in the same folder.

## When a change breaks older apps

The Mac app, with the server inside it, and the extension are updated at
different times. New fields and new endpoints are always fine. When a change breaks an endpoint that
the Mac app or the extension uses, edit `src/server/version.ts`:

- raise `MIN_CLIENT_VERSIONS` when the server no longer works with older apps;
- raise `GLOSS_API_VERSION` when the contract itself changes, and the supported
  range in `extension/lib/compat.mjs` and `desktop/src-tauri/src/compat.rs` in
  the clients that understand it.

Older apps then say what to update.

## Take back a bad release

Hide it first. The download pages return to the previous version within about
ten minutes:

```bash
gh release edit desktop-v0.1.0-alpha.2 --draft
```

Then fix the problem and release the next number. Never move a tag to another
commit.
The database records applied schema migrations, not the Mac app release number.
An app that does not include a migration already recorded in the database
refuses to open it and leaves it unchanged, so do not assume an arbitrary older
app can open current data. To return to the schema from before an update, use
the pre-migration copy and keep the current database files together as
described in [Restore a backup on a Mac](restore-a-backup.md). The Chrome Web
Store also accepts only a higher version, and the next build number provides
that.

If a draft has the right version but a broken or missing file, run the
workflow again with the same tag. It builds that commit again and replaces the
draft files. An existing published release must be returned to draft before
the workflow can attach files. For an immutable release, publish the fix as a
new version.
