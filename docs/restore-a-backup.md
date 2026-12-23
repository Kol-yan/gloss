# Restore a backup on a Mac

When a new version of gloss for Mac has to change how your data is stored, it
first copies the database. If the copy cannot be made, the update of the data
does not start. If the update fails half way, all of it is undone and the
database stays as it was.

The copies are in the app's data folder, next to the database:

```text
~/Library/Application Support/gloss.desktop/
  glossy.db                                  the database in use
  glossy-before-0.2.0-alpha.1-0043.db        the copy made before 0.2.0-alpha.1
```

gloss keeps the last three copies. A copy holds your words, practice history
and settings. It leaves out the text of your writing checks, the memory of
checked and dismissed sentences, the sentences you corrected, and provider keys
(those are in the macOS Keychain). Your grammar rules keep their short phrase and
progress; each gets a new example the next time you correct that mistake. A word you delete later stays in the copies made before that.

## Go back to a copy

Everything you did in gloss after the copy was made is lost, so keep the
current files until you have looked at the result.

1. Quit gloss from its menu bar icon.
2. In Finder, choose **Go → Go to Folder** and enter
   `~/Library/Application Support/gloss.desktop`.
3. Move `glossy.db`, `glossy.db-wal` and `glossy.db-shm` to another folder. The
   last two may be missing.
4. Duplicate the copy you want and rename the duplicate to `glossy.db`.
5. Open the version of gloss you want to use. The version named in the copy, or
   a later one, updates the data again. An earlier version opens it as it is.

## "A newer version of gloss created your saved data"

The installed app is older than the one that last changed the database. It does
not open or change the data. Install the latest gloss, or go back to a copy as
described above to stay on the older version.

A server you run yourself makes no such copies. See
[Back up](../SELF_HOSTING.md#5-back-up).
