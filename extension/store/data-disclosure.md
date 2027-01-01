# Data usage disclosure

Answers for **Privacy practices → Data usage**. The extension connects to the
gloss for Mac app on the same computer. A developer can set another address under
**Advanced**, also one on the internet (HTTPS only); everything the table sends to
"the configured gloss server" then goes there instead of the app. Without the
app the text stays in the browser: only the extension's own checks work, and
**Add to My words** says that it needs the app. On a Mac the extension asks
`http://127.0.0.1:47931` whether the app is running; the request holds no text.

## Consent

After installation the Chrome package opens its own page, `consent.html`. It says
what the extension reads and what goes to gloss for Mac, and asks: **Turn on
checks** or **Not now**. Before **Turn on checks** the extension reads no field,
adds nothing to a page and sends no text. It looks for the app only while its
settings page is open, to show whether the app is connected. **Not now**
and a closed page leave checks off; the page does not open again by itself, and
the toolbar menu has the same button. **Add to My words** and **Check with gloss**
lead to the page. The answer and the switch **Check my writing on all sites** are
one stored value. A copy that already worked before this page existed keeps its
switch after an update.

Firefox asks in its own installation window, so there the page does not open.

## What the extension does with data

| Data | When | Where it goes | Kept by the extension |
|---|---|---|---|
| Text from an eligible writing field | On focus and after an edit pause for local checks; for AI and Learning only the sentences the user changed, after a pause; the whole field only when the user chooses **Check all text** | Local checks go to Harper in the extension service worker. AI and Learning use `POST /api/proofread` or `/api/expressions/writing` on the configured gloss server | Field text and results remain in page and worker memory. The worker's bounded caches are lost when it stops |
| Selected word or phrase and an optional meaning | Only after the user chooses **Add to My words** or adds a meaning | `POST /api/expressions/capture` on the configured gloss server | Not stored in extension settings |
| AI suggestion decision | When the user applies or dismisses an AI suggestion | `POST /api/suggestions/{id}` with the decision and suggestion context, not the full field text | Not stored in extension settings |
| My words list | When highlighting or Learning needs the list | `GET /api/expressions` on the configured gloss server | Background memory for up to two minutes; saved dictionary words use the browser's local extension storage |
| Account and connection status | When a content frame, popup, or settings page requests status | `GET /api/me` on the configured gloss server | Identity is held in service worker memory for the current work |
| Extension version and browser family | With every request to the server, in `X-Gloss-Client`, for example `extension/0.1.0-alpha.1 (chrome)`. In Firefox only with the optional consent to technical data; without it the header is `extension` | The configured gloss server. It stores only the word `extension` with a check | Not stored |
| Whether gloss for Mac is running | On a Mac, when the app could not be reached another way | `GET http://127.0.0.1:47931/` on this computer, without any text | Service worker memory |
| All settings below, when the person moves from a copy installed by hand to the one from the Chrome Web Store | Once, while both copies are installed and after **Turn on checks** in the new one | From the old copy to the new one, inside the browser | The new copy keeps them; the old one removes itself |
| Server version | When connecting, at most once a minute | `GET /api/meta` on the configured gloss server | Service worker memory |
| That this browser's text fields are checked by the extension | While the browser switch is on and gloss for Mac is installed | The gloss for Mac app on this computer, over native messaging. No page address or text | Not stored |
| Address and session of the engine in gloss for Mac | When connecting | From the app to the extension, over native messaging | Service worker memory |
| Selected text for **Check with gloss** | Only after the user chooses it | Opens a new tab at `<configured gloss server>/#text=…`, by default the gloss for Mac app at `http://127.0.0.1:<port>`; the fragment is read by the gloss page and is not part of an HTTP request | The browser may retain that URL in history |
| Dismissed on-device suggestions | When the user dismisses a spelling or grammar suggestion found on this device | Local extension storage on this device, as a keyed hash of the site, the fix and up to three words before it. The words themselves and the address are not stored, and nothing is stored from a private window | The newest 2,000, until restored or the extension is removed |
| Settings | When the user changes them | Local extension storage on this device | Until changed or the extension is removed |
| The user's dictionary. With gloss for Mac it is one list with the app | When the user adds or removes a word, and while the user writes, to pick up words added in the app | Local extension storage, and the gloss for Mac app on the same computer (`/api/ai-settings/dictionary` on a loopback address). Never a website, another server or an AI provider | Until changed or the extension is removed, with a copy of both lists from before they were joined |
| Frame URL and top-level site host | When the extension checks site settings or routes a field operation | Content script to service worker only; these values are not sent to the gloss server | In-memory request context only |

Device-local checks run after a short pause. A text over 6,000 characters is
checked in parts. They make no network request. A local checker
failure stays local and never falls back to a cloud route.

AI proofreading sends up to eight sentences per request, and only sentences the
user changed: typed, pasted, dropped in, or cut from. Initial field text, a
quoted letter and prefilled text stay on the page. Text the user typed while
the page was still loading counts as typed: it is noted in page memory and
dropped when checks are off on that page. When the user types directly
in front of an existing sentence, both count as one until the typed sentence
ends. A paste or drop of more than 2000 characters is sent only after **Check
with AI**. **Check all text** sends the whole field once. A Learning evidence request
carries one changed sentence, with the offsets of parts the user did not type,
and only when it contains a fully typed word. Initial text, paste, drop, Apply
and Undo do not count as typed input.

Requests use the gloss session cookie and set `referrerPolicy: "no-referrer"`.
They do not include the page URL, title, or unrelated page text. Page host and
frame URL are used locally to apply the top-level tab's site setting and key
field state.

The extension never reads password fields, structured fields whose autocomplete
hint names personal details, an address, a login, a code or a card, fields whose
name, id, label, or placeholder names a credential or payment field, read-only or disabled fields,
opted-out fields, single-line inputs with `spellcheck="false"`, or hidden
keyboard sinks of Ace, Monaco, and CodeMirror. Supported text fields in
matching HTTP and HTTPS frames use the top-level tab's site setting.

## Form answers

"What user data do you plan to collect from users now or in the future?"

| Category | Tick | Why |
|---|---|---|
| Personally identifiable information | No | The extension does not request identity details. Text a user writes may contain them and is covered by website content and personal communications below. |
| Health information | No | The extension does not request health information. |
| Financial and payment information | No | Payment-like fields are skipped. |
| Authentication information | No | Password and one-time-code fields are skipped. The extension uses the gloss session cookie only for requests to that gloss server. |
| Personal communications | **Yes** | Eligible field text may be an email, chat message, or comment and can be sent to the gloss server for requested checks. |
| Location | No | The extension does not request location. |
| Other user data (from January 2027) | No | Technical data goes only to the app on the same computer. |
| Web history | No | Page URLs and titles are not sent to the gloss server; site settings stay on the device. |
| User activity | No | The extension does not record keystrokes, clicks, mouse movement, or scrolling. An AI suggestion choice is sent as a decision for that suggestion. |
| Website content | **Yes** | Eligible writing field text and words the user explicitly chooses to save. |

Certifications:

- **I do not sell or transfer user data to third parties, outside of the approved use cases.** Text sent for checking is used to provide the requested gloss suggestions; it is not sold, used for advertising, or sent to data brokers.
- **I do not use or transfer user data for purposes that are unrelated to my item's single purpose.** The data is used to check writing and maintain the user's word list.
- **I do not use or transfer user data to determine creditworthiness or for lending purposes.**

Privacy policy URL: `https://gloss.li/privacy`

## Code map

| Claim | Code |
|---|---|
| Field eligibility and credential exclusions | `content/field-policy.js`, `content/field-registry.js` |
| Local-only Harper checks and failure handling | `content/writing-controller.js`, `writing-local-checker.js`, `packaging/harper-checker.ts` |
| Consent before anything is read | `consent.html`, `consent.js`, `background.js` (`settleConsent`), `lib/settings.mjs` (`consentGiven`) |
| Connection to gloss for Mac | `lib/native-link.mjs`, `lib/open-settings.mjs` |
| Moving to the store copy | `lib/handover.mjs` |
| Changed sentences, AI, and Learning request timing | `content/writing-controller.js` |
| HTTP requests, cookies, timeout, redirect, and referrer policy | `lib/api.mjs` |
| Version check | `lib/compat.mjs`, `lib/api.mjs` |
| Frame and top-level site policy, identity fence, and bounded worker caches | `lib/router.mjs`, `lib/settings.mjs`, `background.js` |
| Word capture and selection URL fragment | `background.js`, `capture.mjs` |
| On-device settings | `lib/settings.mjs`, `background.js` |
| Dictionary, on this computer only | `lib/dictionary.mjs`, `lib/api.mjs`, `background.js` |
| Dismissed on-device suggestions | `lib/dismissals.mjs`, `background.js` |

The Firefox package declares website content and personal communications as
required data, and technical data as optional. It is for desktop Firefox 140 and
later and does not run in private windows.
