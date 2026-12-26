# Restore a backup on a Mac

When the Mac app needs to change the database schema, its embedded server first
makes a copy of `glossy.db` beside the database. If that copy cannot be made,
the migration does not start. Migrations run in one transaction; if one fails,
the database returns to its previous schema and the pre-update copy remains.

Look for these files in the app data folder.

```text
~/Library/Application Support/gloss.desktop/
  glossy.db
  glossy-before-<server-version>-<schema-revision>.db
```

`server-version` is the version of the server bundled with the app. The last
number is the schema revision, taken from the last migration already applied
before this update.

The app keeps up to three automatic copies beside the database when it can
remove older files. Retrying the same schema update replaces its existing
named copy. Copies older than seven days are removed, best-effort, on the next
successful open of the embedded database. If a migration or database open
fails, that attempt does not run expiry cleanup, so the copy made for rollback
remains available. If you want to keep a copy longer, move or copy it outside
the app data folder before the next successful open.

The database copy keeps saved words, progress, practice history, dictionary
entries and usage. A word deliberately saved before the copy can still be in
that copy after the word is later deleted from the current database. The copy
omits checked sentence text, checked and dismissed sentence memory, and the
sentences used as examples for accepted corrections. A grammar rule and its
progress remain; its example is regenerated after the next matching mistake.
Before schema migration `0034`, provider-key records are removed from the copy
because their encrypted value is required. In newer schemas the encrypted
value is blanked. The provider keys themselves are in the macOS Keychain.

Local Mac app settings, including the Block list and shortcuts, are stored in
`settings.json`, outside the database. On macOS, Tauri's app config and app
data directories both resolve to `~/Library/Application Support/gloss.desktop`.
The saved session file `guest-sessions.json` and update-check record
`updates.json` are separate from the database too. The copied engine files are
under `~/Library/Application Support/gloss.desktop/engine/`.

The engine logs are in `~/Library/Logs/gloss.desktop/`. Browser native
messaging manifests are separate files, for example
`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/li.gloss.desktop.json`
and `~/Library/Application Support/Mozilla/NativeMessagingHosts/li.gloss.desktop.json`.
They can remain after the app bundle is moved to the Trash.

## Restore a copy

Everything written to the database after a copy was made is absent from the
restored database. Keep the current database files together in another folder
until you have checked the restored result; they preserve the current state and
can be put back if needed.

1. Quit gloss from its menu bar icon.
2. In Finder, choose **Go → Go to Folder** and enter
   `~/Library/Application Support/gloss.desktop`.
3. Move `glossy.db` and its `glossy.db-wal` and `glossy.db-shm` files, when
   present, together into another folder.
4. Duplicate the backup you want and rename the duplicate to `glossy.db`.
5. Open gloss. The embedded server checks the migrations recorded in the
   database. An app that does not know one of those migrations refuses to open
   the database and leaves it unchanged. Use a current app release if you are
   unsure which release contains the schema revision in the backup name.

If you need to return to the original database you moved aside, quit gloss,
move the currently restored `glossy.db` and any of its `-wal` and `-shm` files
into a separate folder. Move the original database and its matching files
back together.

## A newer version of gloss created your saved data

This message means the installed version cannot open the database. Install the
latest gloss to open it, or restore a copy made at a schema revision your
installed version supports.

## Remove the Mac app

Moving gloss from Applications to the Trash removes the app bundle. It leaves
the database, local settings and logs on the Mac so they are available if you
install gloss again. Provider keys are stored separately in Keychain. Browser
native-messaging manifests live in each browser's Application Support folder,
outside gloss's own data folder, and Open at Login is managed separately by
macOS. After removing the app, check **System Settings → General → Login Items**
and remove gloss there if it is still listed.

The in-app **Help** opens the [install, update and remove guide](https://gloss.li/install).
Its **Remove** section has the optional removal steps for app data, logs,
Keychain entries and browser manifests. Those steps are separate from moving
the app to the Trash.

## Self-hosted servers

For a self-hosted server, follow the manual backup and restore steps in
[Back up](../SELF_HOSTING.md#5-back-up).
