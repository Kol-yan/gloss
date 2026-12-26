# gloss browser extension

A Manifest V3 extension for Chrome (and, as a preview, Firefox) that brings gloss to the pages you read and
the fields you write in:

- **Add to My words**: select a word or a short phrase on any site, right-click,
  and choose **Add to My words**. It is saved to My words, and a small toast
  confirms it and lets you add a meaning in your own words.
- **Highlight My words**: a switch in the toolbar popup marks the words from
  My words on the current page (whole words, any case). Hover a marked word to
  see its meaning.
- **Access**: HTTP and HTTPS sites are enabled at installation. No extra
  permission prompt is needed per site. Turn checks off for a site in the popup.
- **Writing suggestions**: focus a supported field to see local corrections.
  When connected, gloss can request AI suggestions as you type.
- **Check with gloss**: opens the selection in the editor when the server
  provides one.

## Install

Run `npm ci` at the repository root before packaging the extension.

**Chrome, Edge and other Chromium browsers**

1. From the repository root, build into an empty folder of your choice:

   ```bash
   GLOSS_EXTENSION_PACKAGE_OUT="$HOME/gloss-extension" npm run extension:package
   ```

   The Firefox package goes beside it, to `gloss-extension-firefox`. Without the
   variable, the command uses a temporary folder and prints its path. It bundles the shared writing code
   and Harper WebAssembly locally; the extension does not load its checker from
   a CDN.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked** and select the generated package folder.

**Firefox (preview, 140 or newer)**

1. Build the package as above.
2. Open `about:debugging#/runtime/this-firefox`, choose **This Firefox**, then
   choose **Load Temporary Add-on…**.
3. Select `manifest.json` inside `gloss-extension-firefox`.
   The temporary add-on is removed when that Firefox session ends.
4. Website access can be reviewed in `about:addons` on the add-on's
   **Permissions** tab. If access is turned off there, checks do not run on
   pages until it is allowed again.

## Set up

On-device checks work without a workspace. For AI suggestions or My words,
choose one of these options.

- **Mac app.** Start gloss. With the default server setting, the extension
  connects to it by itself, also when the app starts later than the browser,
  restarts or moves to another folder. This works in Chrome, Chromium, Edge,
  Brave, Arc, Dia, Vivaldi and Firefox. A browser installed while the app runs
  is added within a minute.
- **Your own server.** Open the editor in the same browser to start a session.
  In the extension, go to **Settings** → **Advanced**, enter your server
  address, choose **Save address**, then **Check connection**. For the
  [quick start](../README.md#run-it-locally) use `http://127.0.0.1:3000`.
  For `npm run start:local` use `http://127.0.0.1:4173` with private
  guest access enabled.

With the default or a loopback address, the extension asks the Mac app
first. If the app is closed, requests can go to the saved address, which
defaults to `https://gloss.li`. The public site does not create new guest
workspaces. If the app runs but cannot be used, no request goes elsewhere: the
extension says **Update gloss for Mac**, **Update the gloss extension** or
that this browser can't connect. An explicit non-loopback custom address turns
the Mac app off for the extension.

Pages that are already open when the extension is installed, updated or
reloaded start working by themselves. Only after you turn the extension off and
on again do open pages need a reload.

## Using it

**Add to My words.** The selection is trimmed to one line without surrounding
punctuation ("serendipity," becomes "serendipity") and may be up to 80
characters. Saving the same word again, in any case, does not create a
duplicate. When possible, the extension sends the surrounding sentence
(up to 200 characters). The server can save that context and use it to
request a meaning from a model provider. You can also add a meaning yourself.

**Highlight My words.** The switch applies to the current page until it is
switched off or the page is reloaded. Text in inputs, editable areas, scripts,
styles, code blocks and similar elements is never marked. A word added while
highlighting is on appears right away.

**Writing suggestions.** Focus or edit a supported field to run Harper
locally. Open a marked word or the gloss button to review suggestions.
When a workspace and provider are available, eligible text can also be
sent for proofreading automatically after typing pauses.

Only sentences you changed are sent for proofreading: typed, pasted, dropped in,
or cut from. A quoted letter, a form the site filled in and every sentence you
did not touch stay on the page, and a sentence that has an answer is not sent
again. The window then says **Only your changes were checked.** and offers
**Check all text**, which sends the rest of the field once. Text you typed
before gloss had started on a slow page counts as yours: it goes out once, after
the same pause. When you type right
in front of someone else's sentence, the two count as one until yours ends.
Initial text, paste, drop, **Apply** and **Undo** never count as your own use
of a word. AI and Learning work only in supported fields in matching HTTP and HTTPS frames; site settings follow the
top-level tab. Password, read-only, disabled and opted-out fields are
excluded, and so are fields whose name or label asks for a secret, such as a
recovery phrase or a private key. Search boxes and fields for a number, a link
or an address are left out too. In a field that is checked, code, data, logs and
quoted mail stay untouched and are never sent. The gloss app's own pages use their own checks.

Suggestions appear in the panel and as inline marks. Accepting a suggestion
uses the field's editing command if the text still matches the check.
The server receives decisions on AI suggestions. Device-local checks and
dismissals stay on your device.

A dismissed suggestion stays dismissed whatever the connection does, and after
a reload: for an on-device suggestion the extension keeps a coded mark of the
site, the fix and the few words before it, not the words themselves. The same
fix in another place still shows. **Show dismissed** brings it back.

## Editors on web pages

This list is the result of `tests/extension-e2e/real-editors.spec.ts`, which
runs the real libraries in Chromium on a local page: typing, underlines, a fix,
typing on, pasting, the editor's own undo, **Fix all** and its **Undo**.

| Editor | Tested version | Result |
|---|---|---|
| Plain text fields and simple editable text | Chromium | Works |
| ProseMirror and TipTap | TipTap 3.35 | Works |
| Quill | 2.0 | Works |
| Lexical | 0.54 | Works |
| Slate | 0.148 | Works |
| Draft.js | 0.11 | Works |
| A mail reply with a quoted letter | local copy of the layout | Works; real mail sites are not in the test |
| CodeMirror, Monaco, Ace, canvas editors | - | Not supported: no underlines, and gloss changes nothing there |

## Permissions

| Permission | Why |
|---|---|
| `contextMenus` | The **Add to My words** and **Check with gloss** items. |
| `nativeMessaging` | Lets the extension connect to gloss for Mac on this computer, and to no other program. |
| `storage` | Your settings, your dictionary and coded marks of dismissed suggestions, on this device only. With gloss for Mac the dictionary is one list with the app. |
| `scripting` | Starts the packaged scripts in tabs that were open before an install or update. |
| `alarms` | Asks again when a pause of the AI checks ends. |
| `http://*/*`, `https://*/*` host permissions | Run content scripts on web pages and send requested cloud features to the configured gloss server, including gloss.li and optional localhost. |
| Content scripts on `http://*/*` and `https://*/*` | Find supported writing fields in matching frames and, when enabled, highlight My words. Site settings follow the top-level tab. |

There is no `tabs`, `history`, `cookies` or `webRequest`
permission: the popup learns the site from its content script. No file is
exposed to web pages.

## Privacy

- **Stored on this device**: the gloss server address, whether writing checks
  are enabled, and the host names where you turned them off. Field text and
  My words are not stored in extension settings.
- **Your dictionary**: words gloss must not mark, kept in this browser. With
  gloss for Mac it is one list with the app: the words go to gloss on the same Mac,
  and never to a website, another server or an AI provider. Before the two lists
  were joined, a copy of both was kept in the extension's storage.
- **Checked on this device**: on focus and after edits, the extension
  sends a text window to Harper in the extension's service worker after a short
  pause. It makes no network request. A local checker error stays local and
  never falls back to a cloud request.
- **Focus alone sends no field text**: a quoted letter or a form the site filled
  in stays on the page until you edit the field. Coming back to a field asks the
  server for saved answers only about sentences you changed there. Fixes the
  extension still holds in its own memory can show for any text.
- **The link to gloss for Mac**: the browser starts a small helper from the app
  for this extension only, by its ID. No other extension, web page or program
  can use the link. The extension asks it for the address and session of the
  app's engine, which stay in memory, and says whether it looks after this
  browser's text fields. No page address or text passes there.
- **Sent to your configured gloss server**: identity and word-list requests;
  the word you add and an optional surrounding sentence of up to 200
  characters, eligible sentences for proofreading and
  AI suggestion decisions. The server adds a few of your own words to a
  proofreading request, so that the answer can offer one where it fits. A learning evidence request carries one sentence you
  changed, with the offsets of parts you did not type, and only when it contains
  a word you typed in full. The whole field is sent only after
  **Check all text**. Requests include your gloss session cookie
  and omit the page URL, title and referrer.
- **Identity**: cloud requests are bound to the learner and server origin
  returned by gloss. A learner change clears personal word and suggestion
  state; requests are stopped if the current gloss session does not match the
  identity observed by the extension.
- The panel, tooltip and highlight overlays use extension-owned closed shadow
  roots. Word highlights are positioned overlay boxes; the extension does not
  use the CSS Custom Highlight API or rewrite page text. It does add an
  extension-owned host element to the page.
- **Check with gloss** puts the selection in the editor's URL fragment, which
  the browser may keep in history. Use **Add to My words** or the field panel
  if you do not want to put selected text in the URL.

The manifest also declares Firefox data-collection metadata for website content
and personal communications, because eligible typed text may be sent to the
configured gloss server for checking or Learning. Firefox shows it in the
install prompt.

## How it works

Only the background worker talks to the server. Content scripts send it typed
messages; the worker checks the sender frame, top-level tab URL, site setting,
request shape and observed learner identity before cloud dispatch. It uses the
top-level tab host for site policy and keeps the frame URL in local extension
state. Text-bound requests carry the expected learner fence, while the server
still authenticates the session cookie. The bundled Harper checker handles
local checks in the browser's background context. Local-check errors are
returned to the panel and are never retried through a cloud route.

| Server route | Used for |
|---|---|
| `GET /api/me` | Connection status and the learner/origin identity used to bind later requests. |
| `GET /api/expressions` | My words for highlighting and Learning matches. |
| `POST /api/expressions/capture` | **Add to My words** and **Add a meaning**. |
| `POST /api/detect` | Kept for older builds; the current writing suggestions do not send it. |
| `POST /api/proofread` | Eligible sentences for proofreading after typing. The answer also has clearer sentences and words from My words that fit. |
| `GET`, `PUT /api/ai-settings/check-languages` | The languages to check, shown and changed on the settings page. |
| `POST /api/expressions/writing` | Evidence of independent word use. |
| `POST /api/suggestions/{id}` | Apply (`accepted`) and Dismiss (`rejected`) for AI suggestions. |

Files:

| File | Role |
|---|---|
| `manifest.json` | Shared permissions and content-script registration. The package builder creates browser-specific background entries. |
| `background.js` | Context menus, toasts, message routing. |
| `lib/extension-api.js`, `lib/extension-api.mjs` | Shared browser API selection and context-menu creation behavior. |
| `capture.mjs` | Server address rules, words for **Add to My words**, the editor capture URL. |
| `lib/api.mjs` | Requests to the server and reading their answers. |
| `lib/native-link.mjs` | The link to gloss for Mac: the engine's address, whose text fields these are, connecting again. |
| `lib/router.mjs` | Background message handling, caches, pauses, toast wording. |
| `lib/settings.mjs` | Stored settings and per-site checks. |
| `lib/status.mjs` | Popup and settings status lines. |
| `content/field-registry.js`, `content/adapters/`, `content/geometry.js` | Supported field discovery, safe text snapshots and suggestion positioning. |
| `content/field-policy.js` | Credential exclusions and site opt-out rules used by the field registry. |
| `content/early-typing.js` | Notes, in page memory only, what was typed before the other scripts started. |
| `content/panel.js`, `content/writing-controller.js` | Field button, Checks/AI/Learning panel and per-field writing state. |
| `content/highlight.js` | My words overlay boxes and hover meanings. |
| `packaging/` | Builds the shared writing API and local Harper background bundle. |
| `popup.*`, `options.*` | Toolbar popup and settings page. |

Content scripts cannot be ES modules, so they publish globals for later scripts.
The package build creates `writing-shared.js`, which exposes the pure writing
functions as `globalThis.GlossWriting` without loading a framework or a remote
script.

## Development

The source folder is not the production package. From the repository root,
build an unpacked package or ZIP with:

```bash
npm run extension:package
npm run extension:zip
npm run extension:zip -- --store
```

Run `npm test` for unit tests and `npm run test:extension:e2e` for the
temporary-profile Chromium harness. The real editor libraries have a test-only
package of their own in `tests/extension-e2e/editors`, installed on first use. One end-to-end spec starts the standalone
app server from `.next/standalone`, so the command builds the app with
`npm run build` first when that folder is missing, and says so. An existing
build is reused; delete `.next/standalone` or run `npm run build` yourself to
test newer app code. The extension tests cover shared writing
logic, message routing, settings, field safety and panel behavior. The capture
route has its own tests in `tests/server/expressions-capture.test.ts`.

`tests/extension-e2e/typing-cost.spec.ts` keeps typing fast on heavy pages. It
counts the work for one letter and one scroll step, not the time, so a slow
computer does not fail it. To see the time on your computer, run
`npx tsx tests/extension-typing-cost.ts`; add `--memory` for ten minutes of
typing on a virtual clock.

To replace both unpacked packages at their shared development paths, run this
from the repository root:

```bash
npm run extension:package -- --replace-fixed-output
```

This command clears and rebuilds the two sibling output folders.
The ordinary package command requires both selected output folders to be empty,
and the replacement flag refuses every other fixed path. Reload Chrome from
`chrome://extensions`. In Firefox, open
`about:debugging#/runtime/this-firefox`, choose **This Firefox**, choose
**Load Temporary Add-on…**, then select `manifest.json` in the Firefox output
folder. The temporary add-on ends with that Firefox session. Rebuilding at the
fixed paths keeps the browser settings. Every Chrome build has the same permanent
ID, except the package for the Chrome Web Store, which assigns its own.

## Store package

```bash
npm run extension:package
npm run extension:zip
npm run extension:zip -- --store
```

The first command builds Chrome and Firefox unpacked packages in sibling
folders under a temporary directory and prints both paths.
`npm run extension:zip` builds the Chrome production package,
then writes a versioned ZIP to a temporary directory and prints its path. With
`--store` the ZIP is for the Chrome Web Store: its manifest has no `key`, and the
ID from the store must be in the Mac app first
([how to](../docs/releasing.md#the-extension-id-and-the-chrome-web-store)).
Both outputs default outside the repository; set `GLOSS_EXTENSION_PACKAGE_OUT`
or `GLOSS_EXTENSION_ZIP_OUT` to choose another empty package directory or new
ZIP path outside a Git worktree. To rebuild the same unpacked folder every time, set
`GLOSS_EXTENSION_OUTPUT_DIR` to an existing-parent path outside the repository
and run `npm run extension:package -- --replace-fixed-output`; the Firefox build goes to
the same path with a `-firefox` suffix, and a folder that is not an earlier
package build is never wiped. The package includes the local Harper engine,
its WebAssembly file, the shared content API and required license notices. It
excludes packaging source, tests, `README.md`, `CHANGELOG` and `store/`. The
build checks that every file named by each manifest is present and keeps the
default server at `https://gloss.li`. The Chrome store manifest removes only
the Firefox-specific `browser_specific_settings` block; permissions are
unchanged. The Firefox package keeps its Gecko metadata and replaces the
service-worker entry with the event-page `scripts` entry Firefox uses (Firefox
ignores `service_worker` and warns about it). Its minimum desktop Firefox
version is 140 and its Android minimum is 142, the first versions with the
built-in data-collection consent. Both bundles come from the same source;
`web-ext lint` on the Firefox folder reports no errors and no warnings.
The listing text, permission justifications, data disclosure and shot list
are in `store/`.

## Verification status

Extension browser tests package the current
content scripts, use local fixtures and mock server responses, and check field
geometry, hover cards, mouse Apply, frame behavior and failure handling. Real
sites still need a separate manual check.

The packaged MV3 worker lifecycle check exercises local Harper on cold start
and after a worker restart, and records denied external requests. This is
fixture evidence; it does not verify a live gloss service, real model replies,
or a browser in daily use.

## Known limits

- Firefox is a preview. The package is loaded temporarily through
  `about:debugging`, is not signed, is not on the Firefox add-on store and
  disappears when Firefox quits. It was checked in headless Firefox 161 on
  macOS with local fixtures and a mock server: underlines and the badge in a
  plain textarea and a contenteditable field, the hover card, Accept, the
  writing panel, and turning a site off. Not checked in Firefox: the link to
  the Mac app and `gloss://` links, the toolbar popup opened from the toolbar, the
  context menu, Windows and Linux, Firefox for Android (declared as 142 or
  newer but never run), and long-running AI checks with a real model. The
  automated extension-loading tests still target Chromium only; the Firefox
  check is a manual script run, and the page looks the same in both browsers
  apart from font rendering and the browser's own scrollbar and resize grip.
- Automated tests run in Chromium only. Edge has not been checked, and
  automated Chromium coverage does not exercise the real browser context menu.
- Content scripts run in matching HTTP and HTTPS frames. Site settings follow
  the top-level tab. Fields inside page-owned closed shadow roots, Ace, Monaco,
  CodeMirror and canvas editors are unsupported (see
  [Editors on web pages](#editors-on-web-pages)).
- Local checks process at most 6,000 characters. Longer fields are checked in
  a window around a collapsed caret; without a usable caret position they are
  skipped. AI proofreading sends at most eight sentences per request.
- Text a page inserts by itself without telling the field (no input event)
  counts as the page's text, not as yours.
- The extension uses the gloss session cookie and stores no provider API key.
  A workspace that uses a key pasted in the web app is not supported by the
  extension; use the Mac app or a server with its own key.
- Rich editors outside the list above, and accessibility behavior with
  assistive technology, have not been verified.
