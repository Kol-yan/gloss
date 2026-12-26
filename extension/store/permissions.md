# Permission justifications

Answers for the **Privacy practices** tab of the developer dashboard. Each
block is short enough to paste into its field. They describe the store build
made by `npm run extension:zip`, whose manifest has the same permissions as
`extension/manifest.json` (it only drops the Firefox-only
`browser_specific_settings` block).

Manifest entries covered:

| Entry | Where | Justified below |
|---|---|---|
| `alarms` | `permissions` | yes |
| `contextMenus` | `permissions` | yes |
| `nativeMessaging` | `permissions` | yes |
| `scripting` | `permissions` | yes |
| `storage` | `permissions` | yes |
| `http://*/*`, `https://*/*` | `host_permissions` | yes (one field in the form) |
| `http://*/*`, `https://*/*` | `content_scripts.matches` | same field as the host permissions |

The extension asks for nothing else: no `tabs`, `activeTab`,
`cookies`, `history`, `webRequest` or `<all_urls>`.

## alarms

```text
Sets one alarm for the moment a pause of the AI checks ends, for example after the AI provider's limit. The alarm wakes the extension so that open pages ask for the check again. It carries no data, and nothing runs on a schedule.
```

## contextMenus

```text
Adds two items to the right-click menu when text is selected: "Add to My words", which saves the selected word or short phrase to the user's gloss word list, and "Check with gloss", which opens the selected text in the editor of gloss for Mac or of the user's own server. The items appear only for a text selection and do nothing until the user clicks one.
```

## nativeMessaging

```text
Connects the extension to the user's own gloss for Mac app (host name li.gloss.desktop), if it is installed on the same computer. The app then runs the AI checks with the user's own provider key. Over this channel the extension receives the local address and session of the app and tells the app that the extension is checking text in this browser, so the app does not check the same fields. No page address, page content or typed text is sent over it, and no other native program is contacted.
```

## scripting

```text
Starts the extension's own packaged content scripts, the same files the manifest lists, in the HTTP and HTTPS tabs that were already open when the extension was installed or updated. Without it those tabs would have no writing checks until the user reloads them. Only files from the package are used; no code is built from strings or downloaded.
```

## storage

```text
Stores the extension's own settings on this device with chrome.storage.local: the gloss server address, whether writing checks are on, the list of sites where the user turned checks off, the user's dictionary of words not to mark, light or dark as set in gloss for Mac, and keyed hashes of the on-device suggestions the user dismissed, so they stay dismissed after a reload. No page text, typed text or page address is stored. The dictionary stays on this computer. With gloss for Mac installed it is one list with that app, and no other server receives it.
```

## Host permissions (`http://*/*`, `https://*/*`)

```text
The extension's single purpose is to check English writing in text fields on the websites where the user writes, so its content script runs in matching HTTP and HTTPS frames. It checks supported fields in the top-level tab's site setting. On focus and edits it runs device-local Harper checks. After the user edits a field it sends only the sentences the user changed to the gloss server for proofreading; the rest of the field is sent only when the user chooses "Check all text". The extension also marks the user's saved words on a page after the user switches highlighting on in the popup, and shows a confirmation after "Add to My words". The background service worker calls the gloss for Mac app on the same computer, or a self-hosted gloss server the user enters in settings, with the user's gloss session. Without either, it falls back to the default address https://gloss.li, which offers no accounts, so only the checks inside the extension work. It does not send page addresses or titles, and sends field text only for the cloud features described in the data disclosure. Checks can be turned off per site in the popup or for all sites in settings. Password fields, structured fields with autocomplete hints, read-only fields, and fields that opt out are never read.
```

### Why `http://*/*` stays, and why there is no separate localhost entry

There is no localhost entry in the manifest. `http://*/*` covers localhost,
but it is there for ordinary sites:

- **Checks on HTTP pages.** People still write on plain-HTTP sites (intranets,
  older forums, router and NAS admin pages). Dropping `http://*/*` would turn
  checks off there without telling the user, against the single purpose.
- **Self-hosted servers on this computer.** The settings accept an HTTPS
  server, or HTTP only on `localhost`/`127.0.0.1` (`parseAppOrigin` in
  `capture.mjs`). The extension calls a server only after
  `chrome.permissions.contains` confirms access to it.

The store build therefore keeps the host permissions unchanged, and nothing
localhost-specific needs to be removed from it. A narrower store build would
need code changes (see "Possible narrowing" below).

### Possible narrowing (not done)

The background only needs host access to the configured server. A later
version could request `https://gloss.li/*` as the only required host
permission, make other servers optional host permissions requested from the
settings page with `chrome.permissions.request`, and keep the all-sites content
script. The install warning would stay the same ("Read and change all your
data on all websites") because of the content script, so this would not
shorten review; it would only reduce what the background can reach.

## Remote code

Answer: **No, I am not using remote code.**

```text
All JavaScript the extension runs is in the package: the service worker (background.js and its ES module imports), the content scripts listed in the manifest, and the popup and options pages, which load only their own packaged scripts. The extension does not load scripts from any server, does not use eval or new Function, and does not inject code into pages from strings. The gloss server returns JSON data only (suggestions, word lists, account status), which the extension validates and renders as text.
```

## Notes for the reviewer (optional "Additional information" or test instructions)

```text
No account is needed. On any HTTP or HTTPS page with a plain textarea, type "He go to school every day." and pause; "go" is underlined. Point at it to see the card, then click the green text to accept the fix, or Dismiss. This check runs inside the extension and needs no server. AI suggestions, "Add to My words" and "Highlight My words" need the gloss for Mac app (Apple silicon, macOS 13.5 or later, https://gloss.li/install) running on the same computer, or a self-hosted gloss server. Without one of them, "Add to My words" says that saving a word needs gloss for Mac.
```
