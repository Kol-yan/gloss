# Development

## Requirements

- Node 26 (`.nvmrc`; `package.json` requires `>=26 <27`). The database uses
  the built-in `node:sqlite`.
- For AI features: an OpenRouter API key, and optionally a Meta API key for
  speech-to-text, or a [local model](#local-models). The editor and its local
  checks run without any.

## Run locally

```bash
npm ci
```

```bash
cp .env.example .env.local
```

Fill in `.env.local`, then start the app:

```bash
npm run dev
```

The first visit signs you in automatically. Calls paid with a key from `.env.local`
have daily limits (`src/server/config.ts`); a key added in **Settings** has none.

Migrations are applied when the database is first opened. The session cookie
is `Secure` in production only, so plain `http://localhost` works in
development. `/dev/states` shows every UI state with sample data; it is not
served in production.

## Simulated answers

To try the screens without keys, start with simulated model answers. Nothing is
sent to a provider, and the placeholder keys only pass the server's key checks:

```bash
GLOSSY_MODEL_MOCK=true GLOSSY_MODEL_MOCK_CLEAN=true META_API_KEY=simulated OPENROUTER_API_KEY="$(node -e 'console.log("sk-or-v1-" + "x".repeat(16))')" GLOSS_LOCAL_GUEST_ACCESS=true GLOSSY_PUBLIC_URL=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000
```

Then open <http://127.0.0.1:3000/practice>.

## Local models

Name the address of Ollama or LM Studio when you start gloss, then open
**Settings → More: use a local model**:

```bash
GLOSS_LOCAL_MODEL_ADDRESSES=http://127.0.0.1:11434/v1 GLOSS_LOCAL_GUEST_ACCESS=true GLOSSY_PUBLIC_URL=http://127.0.0.1:3000 npm run dev -- --hostname 127.0.0.1 --port 3000
```

LM Studio uses port 1234. Separate several addresses with commas.

## A production build on this computer

```bash
npm run start:local
```

It builds the app and serves it on <http://127.0.0.1:4173>, with the database in
`data/glossy.db`. Set `GLOSS_LOCAL_GUEST_ACCESS=true` in `.env.local` to sign in.
This signs in anyone who can reach the address: never put it behind a proxy or a
tunnel. The command stops when it uses more than 4 GiB of memory.

## Configuration

`.env.example` lists the variables you may need. Never commit real values.

| Variable | Purpose |
|---|---|
| `META_API_KEY` | Meta API key: speech-to-text. |
| `META_API_BASE_URL` | Meta API base URL. |
| `META_ASR_MODEL` | Meta speech-to-text model. |
| `OPENROUTER_API_KEY` | OpenRouter key for text checks, practice and tidying up dictation. |
| `OPENROUTER_FAST_MODEL` | Optional text model from the local price table, or the supported `openai/gpt-oss-120b:floor` and `openai/gpt-oss-120b:nitro` routes; unknown IDs and unpriced presets are refused. |
| `OPENROUTER_FAST_PRICE_IN_PER_M`, `OPENROUTER_FAST_PRICE_OUT_PER_M` | Optional USD-per-million price overrides. Listed-model prices apply when omitted; each override must be at least its local table price and does not enable an unknown model. |
| `AI_ENABLED` | Kill switch for every cloud model call. |
| `DAILY_BUDGET_USD`, `PERIOD_BUDGET_USD` | Spending caps, per UTC day and in total, for calls paid with a key from `.env.local`. |
| `GLOSSY_DATABASE_PATH` | SQLite file, `./data/glossy.db` by default. |
| `GLOSSY_PUBLIC_URL` | Address of this copy. Sign-in without a key needs a loopback address here. |
| `GLOSS_LOCAL_GUEST_ACCESS` | Sign in without a key on this computer only. |
| `GLOSS_LOCAL_MODEL_ADDRESSES` | Addresses of [local models](#local-models) this copy may call. |

What works without keys:

| Keys set | Available |
|---|---|
| none | Editor with local grammar and punctuation checks, history pages |
| `OPENROUTER_API_KEY` | Adds AI checks and practice with generated tasks and reviewed answers |
| both | Adds dictation and answering aloud |

The runtime kill switch needs no restart:

```bash
npm run ai -- status
```

Use `npm run ai -- off` and `npm run ai -- on` to switch it.

## Checks

Run all four before every change:

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

Check documentation links and shell commands with:

```bash
npm run check:docs
```

- `npm test` runs the Vitest suite in `tests/`. It covers routes, sessions and
  invites, the budget, provider adapters, the proofreading diff, evaluation
  rules, practice scheduling, the editor reducer and UI states, and the
  extension's capture contract. Provider calls are stubbed, so no key is
  needed.
- Prompt hashes are pinned: `tests/server/proofread-prompt-version.test.ts` and
  `tests/server/evaluation-prompt-version.test.ts` fail when a prompt changes
  without a version bump and a committed corpus run.

## Checks on GitHub

| When | On Linux | On a Mac |
|---|---|---|
| Push to `main`, pull request | Lint, types, unit tests, build, web and extension end-to-end suites | The app build with the Rust checks, when files it is made of change |
| Every night on `main` | | The extension end-to-end suite |
| Release | | Both of the above; nothing is published until they are green |

Free Mac runners are scarce, so a push asks for one at most. The nightly run
(`.github/workflows/extension-macos.yml`) starts at 09:17 UTC, so a fault that
only a Mac shows appears within about a day. You can also start it by hand. Only
the Mac run covers:

- the connection between the extension and gloss for Mac
  (`mac-bridge.spec.ts` and the Mac tests in `engine-connection-sentence.spec.ts`);
- Command-key shortcuts for undo, paste and select all;
- the position of underlines over text drawn with macOS fonts.

When GitHub finds no Mac for a job in about 15 minutes, it cancels the job.
`restart-lost-mac-jobs.yml` starts such a job again, at most three times. It never
restarts a job that ran and failed.

After a change in `.github/workflows`, run
[actionlint](https://github.com/rhysd/actionlint). Version 1.7.12 does not know the
`queue` key yet:

```bash
actionlint -ignore 'unexpected key "queue"'
```

## Pictures in the README and on the site

One command takes them again:

```bash
npm run screenshots
```

It builds the app, then writes `docs/screenshots/check.png`, `my-words.png` and
`practice.png`, and `public/landing/tile-check.png`, `tile-words.png` and
`tile-dictate.png`. The check is made by the built extension and its on-device
checker, the dictation bar is the Mac app's own page, and the other pictures are
real pages with sample words. It needs no keys and sends nothing to the internet.
It needs Playwright's Chromium (`npx playwright install chromium`) and, for the
same fonts, a Mac.

The command stops when a screen no longer shows what the README says, for example
when the number on the badge differs from the number of red lines. Look at the
pictures before you commit them. `GLOSS_SCREENSHOTS_OUT` writes them to another
folder, `GLOSS_SCREENSHOTS_PORT` changes the port (3741).

## Model-quality runs

`eval/` holds the corpora and runners. Results are committed in
`eval/results/`.

| Runner | Measures |
|---|---|
| `eval/run-proofread.ts` | Planted errors found, false errors, unflagged meaning changes |
| `eval/run-evaluation.ts` | Practice answer verdicts and the feedback a learner reads (bench role `practice-output`) |
| `eval/run-detect-bench.ts` | The older sentence detector: precision, recall and latency |
| `eval/run-languagetool-bakeoff.ts` | LanguageTool and Harper against earlier cloud proofreading results on the same corpus |

The runners refuse to make network calls unless you pass `--live`. Paid runs
are held to a spend cap: `--cap-usd` (with a default) for proofreading and
evaluation, and a fixed cap for the detect bench. The bake-off makes no model
calls. For example:

```bash
node --import tsx eval/run-evaluation.ts --live --cap-usd 0.25
```

## Project layout

```text
src/app          Pages and API route handlers
src/features     Client features: editor, practice, speech, expressions, capture
src/server       Server only: auth, budget, db, models, proofread, detect, practice, dictation
src/shared       Request and response contracts (Zod), used by client and server
src/lib          Shared helpers: text normalization, pronunciation
db/migrations    SQLite schema
extension        Browser extension
desktop          Mac app (Rust and Tauri)
eval             Model-quality corpora, runners and results
tests            Vitest suite
```
