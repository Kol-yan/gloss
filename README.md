# <img src="brand/gloss-mark.svg" alt="" width="40" height="40" align="absmiddle"> gloss

**Write it right. Then make the words your own.**

Free grammar checks · Open source · Bring your own AI key

<img src="docs/readme-hero.png" alt="gloss underlines mistakes in a sentence, shows a word you are learning and takes dictation" width="830">

gloss is for people who write in English as a second language. It checks your
writing and picks out wording worth learning. Then it asks you to use that
wording yourself in short practice rounds: first with the expression in front
of you, later from memory.

The app supports learners from A2 to C1. Its Word Check is a self-report used
to choose practice words, not a formal CEFR assessment.

[Run the editor](#run-it-locally) to check your writing
without an API key. [gloss.li](https://gloss.li) has installation guides
and download status: gloss.li is a landing page, not the app. The hosted
editor and guest sign-up are currently unavailable, and there is no hosted
practice to open there. Practice runs where gloss runs for you — in the
local Mac app or a [self-hosted](SELF_HOSTING.md) copy: write, save the
wording gloss picks out, then practice it from memory. See the
[roadmap](ROADMAP.md) for upcoming work.

| Surface | Status |
|---|---|
| Web app | Run the editor and practice on your own computer or server. |
| Browser extension ([`extension/`](extension/README.md)) | Beta. Chromium build from source with device-local Harper checks; Firefox 140 or newer as an unsigned preview. No store listing yet. |
| macOS app ([`desktop/`](desktop/README.md)) | Beta. Build from source. The app runs its own local engine. |

Built with Next.js, TypeScript, SQLite (`node:sqlite`), the Harper grammar
checker (WebAssembly), Tauri for the macOS app and a Manifest V3 extension.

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


## Models

Routine text jobs (sentence detection, proofreading, practice exercises,
practice translations and dictation clean-up) use a fast tier; the hosted
default is `openai/gpt-oss-120b` via OpenRouter. Evaluating open-ended
practice answers and speech-to-text use their own models. The model proposes
and code decides: positions, diffs, verdicts and schedules come from
deterministic code.

You can bring your own provider keys and choose a model per task in AI
Settings. See [evaluation results](eval/README.md) for corpus history and
[docs/models.md](docs/models.md) for the model catalog, settings, prices and
quotas.

## Architecture

gloss is one Next.js app with a SQLite database (`node:sqlite`). The same
Docker image runs locally, hosted or self-hosted.

```text
Browser                                   Server (Next.js route handlers)
├─ Editor + Harper rule checker (WASM)    ├─ Guest, invite and visitor-key sessions
│   local suggestions, never uploaded     ├─ Budget: hosted quotas and spending caps
├─ Practice: four exercise forms          ├─ Fast tier: detection, proofreading, exercises
├─ Dictation                              ├─ Smart tier: evaluation; fast tier: dictation clean-up
└─ My words                               ├─ Speech tier: speech-to-text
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

Use Node 26. For a fresh checkout on your own computer, run the following
from the repository root in a POSIX shell. This example enables private
guest access and listens only on the loopback interface. Never expose this
setup through a proxy or tunnel.

```bash
npm ci
GLOSS_LOCAL_GUEST_ACCESS=true GLOSSY_PUBLIC_URL=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000
```

Open [the editor](http://127.0.0.1:3000/editor) in your browser. The root
page is the landing page. For a local production build or a server shared
with others, see [self-hosting](SELF_HOSTING.md).

Without any key, the editor and its local checks work. To try the cloud
features without a key, run the app with simulated model answers; the steps are
in [SELF_HOSTING.md](SELF_HOSTING.md#without-docker).

`.env.example` lists the available settings. The optional keys are:

- `OPENROUTER_API_KEY`: adds sentence flags, proofreading and expression
  suggestions.
- `META_API_KEY`: together with the OpenRouter key, adds word-engine practice
  evaluation, the separate saved-expression voice path and dictation.

You can also add your own provider keys in AI Settings instead of using
environment variables.

More detail is in [docs/development.md](docs/development.md). Docker and
backups are in [SELF_HOSTING.md](SELF_HOSTING.md).

## Browser extension

Until a store listing is available, install the unpacked extension:

1. After `npm ci`, run `npm run extension:package` from the repository root.
2. Open `chrome://extensions`, enable **Developer mode** and choose
   **Load unpacked**. Select the generated Chrome folder.
3. Try a supported text field. Local checks work without a server.
   For AI suggestions and My words, run the Mac app or
   [connect your own server](extension/README.md#set-up).

With a connected workspace, eligible text can be sent for checking after
you type. **Add to My words** can also send the surrounding sentence.
See [extension privacy](extension/README.md#privacy) and
[what the learning features send](docs/learning-loop.md#7-text-sent-for-learning-features).

Chrome and other Chromium browsers are supported. Firefox is in preview: it
loads as an unsigned temporary add-on and has the limits listed under
[known limits](extension/README.md#known-limits). See the
[extension installation and setup guide](extension/README.md#install).

## Desktop app

Follow the [Mac installation and build guide](desktop/README.md#run-it-on-macos).
The app starts a local engine and keeps the workspace on this Mac.
Accessibility enables system-wide checks. Dictation also needs microphone
access. Features that use a model require a provider configured in the app.

## Releases

The website, the browser extension and the desktop app have their own version
numbers and changelogs:

- Website and server: [CHANGELOG.md](CHANGELOG.md), tags `web-v…`
- Browser extension: [extension/CHANGELOG.md](extension/CHANGELOG.md), tags
  `extension-v…`
- Desktop app: [desktop/CHANGELOG.md](desktop/CHANGELOG.md), tags `desktop-v…`

For published builds, check [GitHub Releases](https://github.com/Kol-yan/gloss/releases).
If no build is listed for your platform, use the source instructions above.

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
