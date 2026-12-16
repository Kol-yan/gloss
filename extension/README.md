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
- **Writing panel**: focus a supported field to show the gloss button.
  Device-local checks run on focus and edits. The **AI** tab works with eligible
  changed sentences; **Learning** matches My words and can send eligible typed-writing
  evidence as described below.
- **Check with gloss**: opens the selected text in
  the gloss editor.

Cloud features talk only to the configured gloss server. Its built-in default
is `https://gloss.li`, including unpacked installations.

## Install

Load the extension, then visit `https://gloss.li` to start your workspace.

**Chrome, Edge and other Chromium browsers**

1. From the repository root, run `npm run extension:package`. The command prints
   the Chrome and Firefox package folders. It bundles the shared writing code
   and Harper WebAssembly locally; the extension does not load its checker from
   a CDN.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked** and select the generated package folder.

**Firefox (preview, 140 or newer)**

1. Run `npm run extension:package` from the repository root and use the printed
   Firefox package folder.
2. Open `about:debugging#/runtime/this-firefox`, choose **This Firefox**, then
   choose **Load Temporary Add-on…**.
3. Select `manifest.json` inside the printed Firefox package folder. For the
   fixed output, this is `gloss-extension-firefox`, beside `gloss-extension`.
   The temporary add-on is removed when that Firefox session ends.
4. Website access can be reviewed in `about:addons` on the add-on's
   **Permissions** tab. If access is turned off there, checks do not run on
   pages until it is allowed again.

## Set up

1. **Open gloss**: click the toolbar button and choose **Open gloss**, or
   visit [gloss.li](https://gloss.li). For a local server, open its invite link
   in this browser and choose **Continue** so the browser has a session. The
   site starts a workspace automatically when guest enrollment is available;
   there is no sign-in screen. The popup shows "Open gloss" whenever this
   browser has no gloss session yet.
2. **Server address** (only for a self-hosted server): open the extension's
   settings (popup → **Settings**) → **Advanced**. The default is
   `https://gloss.li` for every installation. To use a local server, explicitly
   enter its origin (for the local server command, use
   `http://127.0.0.1:4173`) and choose **Save address**. Web access is already
   granted at installation.
3. Choose **Check connection** under the same panel. It should say
   "Connected to gloss" with the number of checks left today.

The server address defaults to `https://gloss.li`, including for local
installations. To use a self-hosted server, save its origin in the extension
settings and open that server once in the same browser so it can start your
session. If AI or Learning cannot reach or use the server, the tab shows one
short next step; device-local checks remain available.

Pages that were open before the extension was installed or updated need a
reload before highlighting and checks work there.

## Using it

**Add to My words.** The selection is trimmed to one line without surrounding
punctuation ("serendipity," becomes "serendipity") and may be up to 80
characters. Saving the same word again, in any case, does not create a
duplicate. A word saved from a page starts without a meaning; choose
**Add a meaning** in the toast to give it one. Chromium browsers show the two
gloss menu items under a "gloss" submenu.

**Highlight My words.** The switch applies to the current page until it is
switched off or the page is reloaded. Text in inputs, editable areas, scripts,
styles, code blocks and similar elements is never marked. A word added while
highlighting is on appears right away.

**Writing panel.** Focus a supported field to show the gloss button, then open
the panel to see **Checks**, **AI** and **Learning** tabs. The device-local
**Checks** tab runs Harper on a focused or edited field after a short pause.
It checks up to 6,000 characters; in a longer field it checks a window around
a collapsed caret and skips the check if no caret position is available. A local
checker failure is reported as unavailable and never sends that text to the cloud.

The detector sends eligible changed sentences after about 800 ms, even while
the AI tab is closed. Opening the **AI** tab lets gloss request proofreading
for flagged changed sentences; it does not send the whole field for
proofreading. Requests are capped at six per minute. The **Learning** tab
matches My words locally and can ask gloss for
suggestions on eligible changed sentences. Opening that tab is required for
remote Learning requests; typed-writing evidence is sent only under the
conditions described in Privacy.

Only trusted in-field typing and composition edits make a sentence eligible
for remote detection and proofreading. Initial field text, paste, drop,
**Apply** and **Undo** do not trigger remote analysis by themselves and never
count as your own-use. Existing or assisted text may still appear as context in
a sentence changed by qualifying typing or in qualifying Learning evidence;
the evidence request marks assisted ranges. AI and Learning work only in
supported fields in matching HTTP and HTTPS frames; site settings follow the
top-level tab. Password, read-only, disabled and opted-out fields are
excluded. The gloss app's own pages use their own checks.

Suggestions appear in the panel and as inline marks. **Apply** uses the field's
editing command and is accepted only if the field still matches the checked
text; **Dismiss** hides a suggestion. AI **Apply** and **Dismiss** decisions
are sent to your configured gloss server. Device-local checks and dismissals
stay on your device.

## Permissions

| Permission | Why |
|---|---|
| `contextMenus` | The **Add to My words** and **Check with gloss** items. |
| `storage` | Your settings, on this device only. |
| `http://*/*`, `https://*/*` host permissions | Run content scripts on web pages and send requested cloud features to the configured gloss server, including gloss.li and optional localhost. |
| Content scripts on `http://*/*` and `https://*/*` | Find supported writing fields in matching frames and, when enabled, highlight My words. Site settings follow the top-level tab. |

There is no `tabs`, `history`, `cookies`, `scripting` or `webRequest`
permission: the popup learns the site from its content script. No file is
exposed to web pages.

## Privacy

- **Stored on this device**: the gloss server address, whether writing checks
  are enabled, and the host names where you turned them off. Field text and
  word lists are not stored in extension settings.
- **Checked on this device**: on focus and after edits, the local Checks tab
  sends a text window to Harper in the extension's service worker after a short
  pause. It makes no network request. A local checker error stays local and
  never falls back to a cloud request.
- **Sent to your configured gloss server**: identity and word-list requests;
  the word you explicitly add; up to eight eligible changed sentences for
  detection after trusted typing; flagged changed sentences for AI only while
  the AI tab is open; Learning requests while Learning is open; and AI
  suggestion decisions. A Learning evidence request may include up to 6,000
  characters with assisted-range offsets, only when the field contains a fully
  typed token. Longer fields use eligible changed sentences instead of the
  whole field. Initial text, paste, drop, **Apply** and **Undo** do not qualify
  as typed input. Existing or assisted text may be included as context when
  separate typed-input rules pass. Requests include your gloss session cookie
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
| `POST /api/detect` | Eligible changed sentences after typing, to find sentences for AI checks. |
| `POST /api/proofread` | Flagged changed sentences when the AI panel is open. |
| `POST /api/learning` | Learning suggestions for eligible changed sentences. |
| `POST /api/expressions/writing` | Typed-writing evidence requested from the Learning tab. |
| `POST /api/suggestions/{id}` | Apply (`accepted`) and Dismiss (`rejected`) for AI suggestions. |

Files:

| File | Role |
|---|---|
| `manifest.json` | Shared permissions and content-script registration. The package builder creates browser-specific background entries. |
| `background.js` | Context menus, toasts, message routing. |
| `lib/extension-api.js`, `lib/extension-api.mjs` | Shared browser API selection and context-menu creation behavior. |
| `capture.mjs` | Server address rules, words for **Add to My words**, the editor capture URL. |
| `lib/api.mjs` | Requests to the server and reading their answers. |
| `lib/router.mjs` | Background message handling, caches, pauses, toast wording. |
| `lib/settings.mjs` | Stored settings and per-site checks. |
| `lib/status.mjs` | Popup and settings status lines. |
| `content/field-registry.js`, `content/adapters/`, `content/geometry.js` | Supported field discovery, safe text snapshots and suggestion positioning. |
| `content/field-policy.js` | Credential exclusions and site opt-out rules used by the field registry. |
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
```

Run `npm test` for unit tests and `npm run test:extension:e2e` for the
temporary-profile Chromium harness. One end-to-end spec starts the standalone
app server from `.next/standalone`, so the command builds the app with
`npm run build` first when that folder is missing, and says so. An existing
build is reused; delete `.next/standalone` or run `npm run build` yourself to
test newer app code. The extension tests cover shared writing
logic, message routing, settings, field safety and panel behavior. The capture
route has its own tests in `tests/server/expressions-capture.test.ts`.

To replace both unpacked packages at their shared development paths, run this
from the repository root:

```bash
npm run extension:package -- --replace-fixed-output
```

This command clears and rebuilds the two owner-approved sibling output folders.
The ordinary package command requires both selected output folders to be empty,
and the replacement flag refuses every other fixed path. Reload Chrome from
`chrome://extensions`. In Firefox, open
`about:debugging#/runtime/this-firefox`, choose **This Firefox**, choose
**Load Temporary Add-on…**, then select `manifest.json` in the Firefox output
folder. The temporary add-on ends with that Firefox session. Rebuilding at the
fixed paths keeps the Chrome extension ID and browser settings. The Chrome Web
Store ZIP remains a separate package.

## Store package

```bash
npm run extension:package
npm run extension:zip
```

The first command builds Chrome and Firefox unpacked packages in sibling
folders under a temporary directory and prints both paths.
`npm run extension:zip` builds the Chrome production package,
then writes a versioned ZIP to a temporary directory and prints its path.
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

**Current local acceptance.** Extension browser tests package the current
content scripts, use local fixtures and mock server responses, and check field
geometry, hover cards, mouse Apply, frame behavior and failure handling. Real
sites still need a separate manual check; see the task report for exact steps.

**Current evidence.** The current controller has temporary-profile Chromium
fixtures with loopback API mocks, including the production closed-shadow UI.
The packaged MV3 worker lifecycle check exercises local Harper on cold start
and after a worker restart, and records denied external requests. This is
fixture evidence; it does not verify a live gloss service, real model replies,
or an owner-installed browser.

## Known limits

- Firefox is a preview. The package is loaded temporarily through
  `about:debugging`, is not signed, is not on the Firefox add-on store and
  disappears when Firefox quits. It was checked in headless Firefox 161 on
  macOS with local fixtures and a mock server: underlines and the badge in a
  plain textarea and a contenteditable field, the hover card, Accept, the
  writing panel, and turning a site off. Not checked in Firefox: the Mac app
  bridge and `gloss://` links, the toolbar popup opened from the toolbar, the
  context menu, Windows and Linux, Firefox for Android (declared as 142 or
  newer but never run), and long-running AI checks with a real model. The
  automated extension-loading tests still target Chromium only; the Firefox
  check is a manual script run, and the page looks the same in both browsers
  apart from font rendering and the browser's own scrollbar and resize grip.
- Owner-installed Chrome, Firefox and Edge behavior has not been verified;
  automated Chromium coverage does not exercise the real browser context menu.
- Content scripts run in matching HTTP and HTTPS frames. Site settings follow
  the top-level tab. Fields inside page-owned closed shadow roots, Ace, Monaco,
  CodeMirror and canvas editors are unsupported.
- Local checks process at most 6,000 characters. Longer fields are checked in
  a window around a collapsed caret; without a usable caret position they are
  skipped. Detection, AI proofreading and long-field evidence use at most
  eight eligible changed sentences per operation. A qualifying Learning
  evidence request for a field up to 6,000 characters can include the current
  field text.
- The extension uses the gloss session cookie and stores no provider API key.
  Visitor BYOK workspaces are not supported by the extension.
- Host-specific rich editors that do not expose ordinary input events and
  accessibility behavior with assistive technology have not been verified.
