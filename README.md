# gloss

**Turn the words you know into words you use.**

gloss checks your English writing and picks out wording worth learning. Then it
asks you to use that wording yourself in short practice rounds: first with the
expression in front of you, later from memory.

The app supports learners from A2 to C1. Its Word Check is a self-report used
to choose practice words, not a formal CEFR assessment.

An open-source English writing and vocabulary practice app.
Try the hosted app at [gloss.li](https://gloss.li).

| Surface | State |
|---|---|
| Web app | Landing page at `/`; editor at `/editor`; no sign-in, with a guest workspace and optional OpenRouter key. |
| Browser extension ([`extension/`](extension/README.md)) | Chromium beta, locally packaged with device-local Harper checks and session-bound AI/Learning requests. Firefox (140 or newer) in preview as an unsigned temporary add-on, with the limits listed in the extension guide. |
| Desktop app ([`desktop/`](desktop/README.md)) | macOS, beta. |

## How a word moves from passive to active

gloss treats an accepted suggestion as help, not independent use. A word
becomes Active after two accepted uses on different UTC days at least three
days apart.

1. **Write.** Harper checks grammar and punctuation locally. After a typing
   pause, changed sentences can be sent for detection. Ask for proofreading to
   get corrections and up to three expression suggestions.
2. **Choose words.** Save an expression from the editor's Learning tab, or
   answer the onboarding Word Check. Familiarity answers set a starting state;
   they do not count as independent use.
3. **Practise.** Practice sessions mix words that are due. The main word-engine
   session uses on-screen choices and text fields. Its exercises move from
   recognizing a shown word's meaning to choosing it, filling a gap, and
   recalling it from a situation. A separate expression-practice path accepts
   written and spoken responses; spoken audio is transcribed before evaluation.
4. **Build recall.** Clean, unhinted correct answers move non-Active words
   through 1, 3, 7, then 14-day intervals. Clean Active refreshers are due in
   14 days. Other evaluated, non-hidden outcomes are due in one day. If a
   required answer evaluation is unavailable, the attempt is recorded without
   changing the word's rung or due date.
5. **Use words independently.** Writing or speaking evidence on separate UTC
   days can make a word Active. Practice answers and self-reports do not count.

**My words** shows each word's status, practice progress, and independent-use
evidence. The current rules are in [docs/learning-loop.md](docs/learning-loop.md).


## Where the Meta models are used

| Model | Used for | Why |
|---|---|---|
| **Muse Spark 1.3** | Evaluating open-ended word-engine responses and saved-expression practice attempts | It checks a rubric for word-engine output or reports answer facts for saved-expression tasks; code computes the verdict. |
| **gpt-oss-120b** | Proofreading, sentence detection, practice exercises, translations, and dictation cleanup | Routine text jobs use the fast tier. Dictation cleanup cannot add or reorder words. |
| **Muse Voice Transcribe 1.0** | Speech-to-text for the separate saved-expression practice path and dictation | Audio is handled transiently. Spoken answers on that practice path are transcribed before evaluation. |

Routine text jobs use a fast tier: sentence detection, proofreading, practice
exercise generation, practice translations, and dictation cleanup. The hosted
default is `openai/gpt-oss-120b` via OpenRouter.

See [evaluation results](eval/README.md) for corpus history.

Details, settings, prices and quotas are in [docs/models.md](docs/models.md).

## Architecture

gloss is one Next.js app with a SQLite database (`node:sqlite`). The same
Docker image runs locally, hosted or self-hosted.

```text
Browser                                   Server (Next.js route handlers)
├─ Editor + Harper rule checker (WASM)    ├─ Guest, invite and visitor-key sessions
│   local suggestions, never uploaded     ├─ Budget: hosted quotas and spending caps
├─ Practice: four exercise forms          ├─ Fast tier: detection, proofreading, exercises
├─ Dictation                              ├─ Muse Spark: evaluation; fast tier: dictation clean-up
└─ My words                               ├─ Muse Voice Transcribe: speech-to-text
                                          └─ SQLite
```

- **Local checks with selective cloud requests.** Rule-based checks run in the
  browser. Cloud requests follow eligible typing, feature use, or an explicit
  action such as proofreading or practice.
- **The model proposes, code decides.** Models return corrected sentences or
  facts about an answer. Positions, diffs, verdicts and schedules come from
  deterministic code.
- **Hosted budgets and visitor keys.** Hosted calls reserve a worst-case cost
  and check learner quotas and instance daily and period ceilings. BYOK calls
  have no Gloss daily quota or operator spending ceiling; for unpriced BYOK
  models there is no local per-call money bound. Gloss allows at most two active
  calls per learner and provider connection, with no per-minute BYOK cap.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the data model, API, budget and
identity rules.

## Run it locally

You need Node 26.

```bash
npm ci
```

```bash
cp .env.example .env.local
```

```bash
npm run dev
```

In development the first visit starts a guest session automatically. For a
larger allowance, create an invite and open the printed `/join/…` link:

```bash
npm run invite -- --label dev --uses 1 --profile pilot
```

`.env.example` lists the available settings:

`META_API_KEY`, `META_API_BASE_URL`, `META_TEXT_MODEL`, `META_ASR_MODEL`,
`OPENROUTER_API_KEY`, `OPENROUTER_FAST_MODEL`,
`OPENROUTER_FAST_PRICE_IN_PER_M`, `OPENROUTER_FAST_PRICE_OUT_PER_M`,
`BYOK_TRUST_PROXY_HEADERS`, `AI_ENABLED`, `DAILY_BUDGET_USD`,
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `GLOSSY_DATABASE_PATH`,
`GLOSSY_PUBLIC_URL`.

What needs which key:

- No keys: the editor and its local checks.
- `OPENROUTER_API_KEY`: adds sentence flags, proofreading and expression
  suggestions.
- Both keys: adds word-engine practice, the separate saved-expression voice
  path and dictation.

More detail is in [docs/development.md](docs/development.md). Docker and
backups are in [SELF_HOSTING.md](SELF_HOSTING.md).

## Browser extension

Until a store listing is available, install the unpacked extension:

1. Run `npm run extension:package` from the repository root and note the
   generated package folder printed by the command.
2. Open gloss in the same browser to create a guest workspace, or open an invite
   link and press **Continue**.
3. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
4. Choose **Load unpacked** and select the generated package folder.
5. Open the extension settings and choose **Check connection**. The default
   gloss server is `https://gloss.li`; set a different origin only when using a
   self-hosted server.

Local checks run on the device. Detection and proofreading send eligible text
to the configured gloss server. A captured selection opens in the editor and
can enter its normal cloud detection flow; if it matches a saved expression,
the editor can also send it for independent-use evidence. Opening Learning can
send qualifying typed text and assisted ranges for independent-use evidence,
and request expression suggestions. Extension requests use the current gloss
session and do not include the page address, title, or referrer. The extension
stores no provider keys and does not support visitor BYOK workspaces. See
[what the learning features send](docs/learning-loop.md#5-text-sent-for-learning-features).

Chrome and other Chromium browsers are supported. Firefox is in preview: it
loads as an unsigned temporary add-on and has the limits listed under
[known limits](extension/README.md#known-limits). See the
[extension installation and setup guide](extension/README.md#install).

## Desktop app

Until a signed download is available, use the macOS build from the
**Desktop app (macOS)** GitHub Actions workflow or build it from source.
Move `gloss.app` to Applications and allow Accessibility and microphone
access when macOS asks. There is no sign-in: on first launch the app creates
its own guest workspace on the server and keeps it.

See the [Mac installation and build guide](desktop/README.md#run-it-on-macos).

## Releases

The website, the browser extension and the desktop app have their own version
numbers and changelogs:

- Website and server: [CHANGELOG.md](CHANGELOG.md), tags `web-v…`
- Browser extension: [extension/CHANGELOG.md](extension/CHANGELOG.md), tags
  `extension-v…`
- Desktop app: [desktop/CHANGELOG.md](desktop/CHANGELOG.md), tags `desktop-v…`

Downloads (the macOS `.dmg` and the extension zip) are attached to
[GitHub Releases](https://github.com/Kol-yan/gloss/releases).

## Tests and checks

```bash
npm run check:docs
```

The documentation check validates local Markdown links and the syntax and
repository targets of commands shown in shell blocks. Run the code checks with:

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

- End-to-end smoke tests drive headless Chromium against a production build, a
  fresh temporary database and simulated model providers (`GLOSSY_MODEL_MOCK`),
  so they need no keys and never call a provider. Install the browser once with
  `npx playwright install chromium`, then run `npm run test:e2e`.

- `npm test` runs the Vitest suite in `tests/` with provider calls stubbed, so
  it needs no keys.
- The proofreading and evaluation prompts are pinned by hash. Changing one
  fails the tests until a new corpus run is committed to `eval/results/`.
- The corpus runners in `eval/` call models only with `--live`, and only up to
  a spend cap.

## Licence

gloss is licensed under [AGPL-3.0-only](LICENSE). If you run a modified
version for other people over a network, you must offer them its source.

Third-party packages keep their own licences. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The models are reached over
their providers' APIs under those providers' terms. No model weights are
included.
