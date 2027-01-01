# Firefox Add-ons listing

Text for the submission form on addons.mozilla.org.

## Summary

```text
Checks English spelling, grammar and punctuation as you type. The checks run inside your browser and need no account. AI suggestions and saved words work with the free gloss app for Mac.
```

## Description

```text
gloss checks your English while you write on the web. Type an email, a comment or a chat message and pause: mistakes in spelling, grammar and punctuation get a red underline. Point at one to see the fix, then click the fix to accept it, or choose Dismiss.

These checks run inside Firefox. They need no account, no key and no other app, and they don't send your text anywhere.

**More with gloss for Mac**

These need the free gloss app for Mac running on the same computer:

- AI suggestions: mistakes that simple checks miss, and clearer ways to say it. You connect your own AI provider or a local model. Many providers charge for use.
- My words: select a word on a page, right-click and choose Add to My words.
- Highlight My words: see your saved words marked on the page you are reading.

The app needs a Mac with Apple silicon and macOS 13.5 or later. On other computers, only the checks inside the browser work.

**What gloss sends**

Without the Mac app, your text stays in the browser. When the app is running, the extension sends it the sentences you change, the words you add with the sentence around them, text you select and open with Check with gloss, the words in your dictionary, which of your saved words you used, and your choice on each AI suggestion. The whole field is sent only when you choose Check all text. For AI suggestions, the app passes text to the AI provider you set up. If you enter another gloss server under Advanced, your text goes to that server instead of the app. Page addresses and page titles are never sent. Firefox asks for your consent to this when you install gloss.

**You stay in control**

- Turn checks off for one site, for an hour or for good, or for all sites.
- gloss skips password fields, fields marked for names, emails, card numbers or one-time codes, search boxes and read-only fields.

**Good to know**

gloss is an early version, so expect some rough edges. Google Docs and code editors are not supported.

Open source under the Apache License 2.0: https://github.com/Kol-yan/gloss
```

## Other fields

| Field | Value |
|---|---|
| Category | Language Support |
| Experimental | Yes, while gloss is an alpha |
| Requires payment, non-free services or additional hardware | Yes: the AI features need a Mac, and an AI provider may charge |
| Android | No |
| Support website | `https://github.com/Kol-yan/gloss/issues` |
| License | Apache License 2.0 |
| Privacy policy | Yes. Paste the text of `https://gloss.li/privacy` |
| Source code | Yes. Attach the source archive |

## Files to upload

From the released tag, with the build number of that release:

```bash
GLOSS_BUILD=12 GLOSS_EXTENSION_SOURCE_OUT="$HOME/gloss-firefox" npm run extension:source -- --verify
```

It writes the add-on, `gloss-extension-firefox-<version>.zip`, and its source,
`gloss-extension-source-<version>.zip` with build instructions inside. Then it
builds the add-on again from that archive, as a reviewer does, and stops if one
byte is different.

## Notes for the reviewer

Replace `[TAG]` with the release tag of the extension and `[BUILD]` with the last
number of its version.

```text
TESTING WITHOUT OTHER SOFTWARE
No account is needed. Checks are on after the installation, because the installation window of Firefox asks for consent to the data. On any page with a text box, type "He go to school every day." and pause: "go" is underlined. Point at it and click the fix. This check runs inside the extension.

GLOSS FOR MAC
AI suggestions, "Add to My words" and "Highlight My words" need the free gloss for Mac app (Apple silicon, macOS 13.5 or later, https://gloss.li/install). Without it, these features say that they work with the app. AI suggestions also need the user's own AI provider key or a local model.
The extension finds the app through native messaging (host li.gloss.desktop) and then talks to it at a 127.0.0.1 address. Typed text goes to that address, not over native messaging. If the app is missing, the extension only asks http://127.0.0.1:47931 whether it is running and sends no text.

DATA
websiteContent and personalCommunications are declared because sentences the user changes in a text field are sent to the app, and the app sends them to the AI provider the user set up. Page addresses and titles are not sent. technicalAndInteraction is optional: only with it does the extension tell the app its version and that the browser is Firefox. The add-on does not run in private windows.

SOURCE CODE AND BUILD
Public source: https://github.com/Kol-yan/gloss/tree/[TAG]
The attached archive is the same source plus BUILD-FOR-REVIEW.md. The build needs Node 26, not the default Node 24, with the npm that comes with it.
1. npm ci
2. GLOSS_BUILD=[BUILD] GLOSS_EXTENSION_PACKAGE_OUT="$HOME/gloss-extension" npm run extension:package
The Firefox package is in $HOME/gloss-extension-firefox. BUILD-FOR-REVIEW.md in the archive has the same steps. background.js, writing-shared.js and lib/status-line.mjs are bundled with esbuild and not minified; the other scripts are copied as they are.

THIRD-PARTY LIBRARIES
harper.js 3.2.0, unmodified, from npm: https://www.npmjs.com/package/harper.js/v/3.2.0. Its harper_wasm_bg.wasm is included byte for byte. Source: https://github.com/automattic/harper
zod 4.6.7, unmodified, from npm: https://www.npmjs.com/package/zod/v/4.6.7. Source: https://github.com/colinhacks/zod
The extension loads no remote code.
```
