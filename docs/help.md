# Updating, removing and troubleshooting

To install gloss, use the [install page](https://gloss.li/install).

## Update

Your words, settings and keys stay.

**Mac app**

1. Choose **Quit gloss** in the menu bar icon.
2. [Download](https://gloss.li/download/mac) the new version, drag it into
   Applications and choose **Replace**.
3. Open it. macOS may ask for **Open Anyway** again.

Before an update changes the database, the app keeps a copy:
[Restore a backup](restore-a-backup.md).

**Chrome extension**

1. [Download](https://gloss.li/download/extension) it and put the new files in the
   same folder.
2. Press the reload arrow on the gloss card in `chrome://extensions`.

## Troubleshooting

### macOS does not open the app

Choose **Done** (**Cancel** on macOS 13 and 14), not Move to Trash. Then open
**System Settings → Privacy & Security** and choose **Open Anyway**. The button is
there for about an hour after you tried to open the app.

If it does not appear, run this once in Terminal and open gloss again:

```bash
xattr -dr com.apple.quarantine /Applications/gloss.app
```

### Checks or dictation do not work in other apps

The app needs two permissions:

- **Access to your apps** (Accessibility; from macOS 27.3, System & App Protection
  Override): to read the text you write, paste a fix and notice the dictation key.
- **Microphone**: for dictation. macOS asks the first time.

In gloss, open **Settings → General**. If **Access to your apps** says **Off**, choose
**Allow**. If it says **All apps** but nothing happens after an update, turn gloss off
and on again in that section of System Settings.

AI suggestions, dictation and practice also need a provider key or a local model in
**Settings → Providers**.

### The extension does not connect to the Mac app

Open the gloss icon in the browser toolbar. It says **Connected to gloss for Mac** when
the app is running. With the default connection, the extension checks spelling and
grammar while the app is closed. If you set a server address in extension Settings,
the extension uses that server for AI checks when AI is available there.

### Something else

Choose **Help → Report a problem** in the menu bar icon, or
[open an issue](https://github.com/Kol-yan/gloss/issues).

## Remove

1. Remove the extension in `chrome://extensions` and delete its folder.
2. Choose **Quit gloss** in the menu bar icon and move gloss from Applications to the
   Trash. If it is still listed in **System Settings → General → Login Items**, remove
   it there.
3. Delete the small file the app keeps for each browser:

   ```bash
   cd ~/Library/"Application Support" && rm -f {Google/Chrome,Chromium,"Microsoft Edge",BraveSoftware/Brave-Browser,"Arc/User Data","Dia/User Data",Vivaldi,Mozilla}/NativeMessagingHosts/li.gloss.desktop.json
   ```

Your words, settings and practice history stay on this Mac in case you come back. To
delete them for good, with the copies made before updates:

```bash
rm -rf ~/Library/"Application Support"/gloss.desktop ~/Library/{Logs,Caches,WebKit}/gloss.desktop
```

Provider keys are in the macOS Keychain. Open Keychain Access, search for
`com.gloss.desktop.provider-keys` and delete what it finds.

## Build from source

- [Mac app](../desktop/README.md#run-it-on-macos)
- [Browser extension](../README.md#browser-extension), also for Firefox
- [Web app](../README.md#run-it-locally)
