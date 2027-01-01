# gloss browser extension

Checks spelling and grammar in the text fields of any website, saves words to **My
words** and marks them on the pages you read. For Chrome and other Chromium browsers;
Firefox is a preview.

## Install

Download it from the [install page](https://gloss.li/install#extension), or build it from
the repository root into an empty folder:

```bash
npm ci
GLOSS_EXTENSION_PACKAGE_OUT="$HOME/gloss-extension" npm run extension:package
```

**Chrome, Edge and other Chromium browsers:** open `chrome://extensions`, turn on
**Developer mode**, choose **Load unpacked** and select the folder.

**Firefox 140 or newer:** open `about:debugging#/runtime/this-firefox`, choose **Load
Temporary Add-on…** and select `manifest.json` in `gloss-extension-firefox`, which the
build puts beside the first folder. Firefox removes it when it quits.

## Set up

Chrome opens a page that says what gloss reads and sends. Choose **Turn on checks**:
spelling and grammar checks then work at once, also in tabs that were already open. Until
then gloss reads nothing. After **Not now** the same button is in the toolbar menu. Firefox
asks in its own installation window instead.

AI suggestions and My words need the Mac app: start gloss, and the extension finds it by
itself in Chrome, Chromium, Edge, Brave, Arc, Dia, Vivaldi and Firefox.

Without the app, only the checks inside the extension work and nothing you write leaves
the browser. **Add to My words** then says that it needs the app. There is no app for
Windows, Linux or ChromeOS, so there the extension offers no way to open or download it. If the app runs but cannot be used,
the extension says what to update.

To work on the extension with gloss [run from source](../README.md#run-it-locally), set
`http://127.0.0.1:3000` under **Settings → Advanced**. Any address other than the default
or a loopback one turns the Mac app off for the extension.

## Using it

**Writing suggestions.** Type in a field and pause. Point at an underlined word, or open
the gloss button, to see the fix. **See more** opens the whole list on the same
suggestion. AI gets only the sentences you changed; a quoted letter,
a prefilled form and text you did not touch stay on the page. **Check all text** sends the
rest of the field once. A paste of more than 2000 characters waits for **Check with AI**.
A dismissed suggestion stays dismissed; **Show dismissed** brings
it back.

**Add to My words.** Select up to 80 characters, right-click and choose it. The sentence
around the word (up to 200 characters) goes along when it can be read, and the server may
use it to ask a model for the meaning. You can add your own.

**Highlight My words.** The switch in the popup marks your words on this page until you
reload it. Point at one to see its meaning.

**Check with gloss.** Right-click a selection to open it in the editor of the Mac app.

**Turn checks off** for one site, for good or for an hour, in the popup.

## Editors on web pages

What `tests/extension-e2e/real-editors.spec.ts` finds with the real libraries in Chromium:
typing, underlines, a fix, pasting, undo and **Fix all**.

| Editor | Tested version | Result |
|---|---|---|
| Plain text fields and simple editable text | Chromium | Works |
| ProseMirror and TipTap | TipTap 3.35 | Works |
| Quill | 2.0 | Works |
| Lexical | 0.54 | Works |
| Slate | 0.148 | Works |
| Draft.js | 0.11 | Works |
| A mail reply with a quoted letter | local copy of the layout | Works |
| CodeMirror, Monaco, Ace, canvas editors | - | Not supported: no underlines, and gloss changes nothing there |

## Permissions

| Permission | Why |
|---|---|
| `contextMenus` | The **Add to My words** and **Check with gloss** items. |
| `nativeMessaging` | Lets the extension connect to gloss for Mac on this computer, and to no other program. |
| `storage` | Your settings, your dictionary and coded marks of dismissed suggestions, on this device only. With gloss for Mac the dictionary is one list with the app. |
| `scripting` | Starts the packaged scripts in tabs that were open before checks were turned on or the extension was updated. Not in Firefox, which does it by itself. |
| `alarms` | Asks again when a pause of the AI checks ends. |
| `http://*/*`, `https://*/*` host permissions | Run content scripts on web pages and reach the gloss engine on this computer, or the address set under **Advanced**. |
| Content scripts on `http://*/*` and `https://*/*` | Find supported writing fields in matching frames and, when enabled, highlight My words. Site settings follow the top-level tab. |

There is no `tabs`, `history`, `cookies` or `webRequest` permission, and no file is
exposed to web pages.

## Privacy

- **On this device only:** Harper checks your text in the extension's service worker. It makes no request, and an error there never falls back to the cloud.
- **Stored on this device:** the server address, whether checks are on, the sites where
  they are off, your dictionary, and coded marks of dismissed suggestions (the site, the
  fix and the few words before it, not the words themselves). A private window leaves no
  such marks.
- **Your dictionary** is one list with the app when gloss for Mac is installed. It never
  goes to a website, another server or an AI provider.
- **Sent to gloss for Mac:** the sentences you changed, the words you add with the
  sentence around them, your choice on AI suggestions, and one sentence with a word of
  yours in it as evidence that you used it. Paste, drop, **Apply** and **Undo** never
  count as your own use. Requests carry the gloss session cookie, never the page address,
  title or referrer. The app adds a few of your own words to a check, so that the
  answer can offer one.
- **Never read:** password, read-only and disabled fields, fields that ask for a secret,
  a card number or a code, search boxes, fields for a number, a link or an
  address, and fields that opt out.
  Code, data, logs and quoted mail in a checked field are never sent.
- **The link to gloss for Mac:** the browser starts a small helper of the app for this
  extension only. The extension gets the address and session of the app's engine, keeps
  them in memory, and says that it looks after this browser's fields. No page address or
  text passes there.
- **Check with gloss** puts the selection in the address of a new tab, so browser history
  may keep it.

Firefox shows its own data notice at installation, because typed text may be sent to
gloss for Mac and from there to your AI provider. There you can also let the extension
tell the app its version and browser. The Firefox package does not run in private windows. The full list is in the [data disclosure](store/data-disclosure.md).

## How it works

Only the background worker talks to the server. Content scripts send it typed messages; it
checks the sender, the site setting and the learner before any request.

| Server route | Used for |
|---|---|
| `GET /api/me` | Connection status and the learner/origin identity used to bind later requests. |
| `GET /api/expressions` | My words for highlighting and Learning matches. |
| `POST /api/expressions/capture` | **Add to My words** and **Add a meaning**. |
| `POST /api/proofread` | Eligible sentences for proofreading after typing. The answer also has clearer sentences and words from My words that fit. |
| `GET`, `PUT /api/ai-settings/check-languages` | The languages to check, shown and changed on the settings page. |
| `POST /api/expressions/writing` | Evidence of independent word use. |
| `POST /api/suggestions/{id}` | Apply (`accepted`) and Dismiss (`rejected`) for AI suggestions. |

| File | Role |
|---|---|
| `manifest.json` | Shared permissions and content-script registration. The package builder creates browser-specific background entries. |
| `background.js` | Context menus, toasts, message routing. |
| `lib/extension-api.js`, `lib/extension-api.mjs` | Shared browser API selection and context-menu creation behavior. |
| `capture.mjs` | Server address rules, words for **Add to My words**, the editor capture URL. |
| `lib/api.mjs` | Requests to the server and reading their answers. |
| `lib/native-link.mjs` | The link to gloss for Mac: the engine's address, whose text fields these are, connecting again. |
| `lib/handover.mjs` | Moves the settings from a copy installed by hand to the one from the Chrome Web Store. Off until the store has given an ID. |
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
| `consent.*` | The question after the installation. Its answer is the browser switch, `checksEnabled`. |

Content scripts cannot be ES modules, so they publish globals for later scripts. The
package build creates `writing-shared.js`, which exposes the shared writing functions as
`globalThis.GlossWriting`.

## Development

The source folder is not the production package. From the repository root:

| Command | What it does |
|---|---|
| `npm run extension:package` | Builds the Chrome and Firefox folders. Without `GLOSS_EXTENSION_PACKAGE_OUT` it uses a temporary folder and prints its path. |
| `npm run extension:package -- --replace-fixed-output` | Rebuilds the folder named in `GLOSS_EXTENSION_OUTPUT_DIR` and its `-firefox` sibling. A folder that is not an earlier build is never wiped. |
| `npm run extension:zip` | Builds the Chrome ZIP and prints its path; `GLOSS_EXTENSION_ZIP_OUT` chooses it. |
| `npm run extension:zip -- --store` | The ZIP for the Chrome Web Store, without a `key`. The store's ID must be in the Mac app first ([how to](../docs/releasing.md#the-extension-id-and-the-chrome-web-store)). |
| `npm run extension:source` | Builds the Firefox ZIP and the source archive for Mozilla's reviewers; `GLOSS_EXTENSION_SOURCE_OUT` chooses the folder. `-- --verify` builds the ZIP again from the archive and compares every byte. |
| `npm test` | Unit tests. |
| `npm run test:extension:e2e` | Browser tests in Chromium with a temporary profile. They reuse `.next/standalone`; run `npm run build` to test newer app code. |

After a rebuild, press the reload arrow in `chrome://extensions`. Output folders must be
outside the repository. The texts for the store are in `store/`.

The Firefox package replaces the service worker with the event page Firefox uses. It needs
desktop Firefox 140, the first version with the built-in data consent. Packages are
bundled but not minified, so that store reviewers can read them.

`tests/extension-e2e/typing-cost.spec.ts` keeps typing fast on heavy pages. It
counts the work for one letter and one scroll step, not the time, so a slow
computer does not fail it. To see the time on your computer, run
`npx tsx tests/extension-typing-cost.ts`; add `--memory` for ten minutes of
typing on a virtual clock.

## Limits

- **Not supported:** closed shadow roots, Ace, Monaco, CodeMirror and canvas editors.
- **Long fields:** above 6,000 characters, the text is checked on this device in parts,
  the part with the caret first. AI gets at most eight sentences per request.
- Text that a page inserts without an input event counts as the page's text, not yours.
- The extension takes no provider key. Add the key in the Mac app.
