# Permission justifications

Answers for the **Privacy practices** tab of the developer dashboard. Each
block is short enough to paste into its field. They describe the store build
made by `npm run extension:zip -- --store`, whose manifest has the same
permissions as `extension/manifest.json`. The Firefox package has no
`scripting`: Firefox starts the content scripts in open tabs by itself.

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
Sets one alarm for the end of a pause in AI checks, for example after the AI provider's limit is reached, so that open pages can ask for the check again. It carries no data, and nothing runs on a regular schedule.
```

## contextMenus

```text
Adds two items to the right-click menu for selected text. "Add to My words" saves the selected word or short phrase to the user's word list in gloss for Mac. "Check with gloss" opens the selected text in the editor of gloss for Mac, or at the address the user entered under Advanced. Nothing happens until the user clicks an item, and before the user has turned on checks both items only open the consent page. Without the app, both items say that they work with it.
```

## nativeMessaging

```text
Connects the extension to the user's own gloss for Mac app (host name li.gloss.desktop) if it is installed on the same computer. Over this channel the extension receives the app's local address and session, and tells the app that the extension is checking text in this browser, so the app does not check the same fields. No page address, page content or typed text is sent over this channel, and no other native program is contacted.
```

## scripting

```text
Starts the extension's own packaged content scripts in tabs that were already open when the user turns on checks after installing, or when the extension is updated. Without it, those tabs would have no writing checks until the user reloads them. Only files from the package are used. No code is built from strings or downloaded.
```

## storage

```text
Keeps the extension's settings on this device: whether checks are on, whether the first question was shown, the sites where the user turned them off or paused them, the user's dictionary of words not to mark, light or dark appearance, the optional server address under Advanced, and coded marks of dismissed suggestions so they stay dismissed. Page text and typed text are not stored. If gloss for Mac is installed, the dictionary is one list with that app on the same computer.
```

## Host permissions (`http://*/*`, `https://*/*`)

```text
gloss checks English in the text fields where the user writes, and people write on any site: mail, forums, work tools, forms. The sites can't be listed in advance, and activeTab would need a click before every check, so mistakes could not be shown while typing. The content script checks supported text fields inside the browser. If the gloss for Mac app is running on the same computer, the extension sends it the sentences the user changed; the whole field is sent only when the user chooses Check all text. If the user turns on Highlight My words, saved words are looked up on that page inside the browser. Page addresses and titles are never sent. Fields for passwords, card numbers and codes, search boxes and read-only fields are skipped. The user can turn checks off for one site or for all sites.
```

### Why `http://*/*` stays, and why there is no separate localhost entry

There is no localhost entry in the manifest. `http://*/*` covers localhost,
but it is there for ordinary sites:

- **Checks on HTTP pages.** People still write on plain-HTTP sites (intranets,
  older forums, router and NAS admin pages). Dropping `http://*/*` would turn
  checks off there without telling the user, against the single purpose.
- **gloss on this computer.** By default the extension talks only to gloss for
  Mac on this computer. The address field under Advanced is for developers and
  accepts any HTTPS address, or HTTP on `localhost`/`127.0.0.1`
  (`parseAppOrigin` in `capture.mjs`). Text to check then goes to that address
  instead of the app. The extension calls it only after
  `chrome.permissions.contains` confirms access to it.

The store build therefore keeps the host permissions unchanged, and nothing
localhost-specific needs to be removed from it.

## Remote code

Answer: **No, I am not using remote code.**

```text
All JavaScript the extension runs is in the package: the service worker (background.js and its ES module imports), the content scripts listed in the manifest, and the popup, options and consent pages, which load only their own packaged scripts. The extension does not load scripts from any server, does not use eval or new Function, and does not inject code into pages from strings. The gloss server returns JSON data only (suggestions, word lists, account status), which the extension validates and renders as text.
```

## Notes for the reviewer (Test instructions)

```text
No account is needed. After installation, choose Turn on checks on the page that opens; until then the extension reads nothing. If that page was closed, the toolbar menu has the same button. On any page with a text box, type "He go to school every day." and pause: "go" is underlined. Point at it and click the fix. This works on every system without other software. AI suggestions and My words need the free gloss for Mac app (Apple silicon, macOS 13.5 or later, https://gloss.li/install). Without it, these features say that they work with the app.
```
