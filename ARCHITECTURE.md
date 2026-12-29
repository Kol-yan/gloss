# Architecture

gloss is one Next.js application with a SQLite database on a persistent disk. The same Docker image runs the hosted instance and self-hosted installs.

```text
Browser                                   Server (Next.js route handlers)
├─ Editor + rule checker (WASM worker)    ├─ Session and invites
│   local suggestions, never uploaded     ├─ Budget: quotas + daily spend ceiling
├─ Practice: writing and voice            ├─ Proofread, practice situations (fast tier)
└─ History                                ├─ Evaluation of answers; dictation clean-up (fast tier: gpt-oss-120b)
                                          ├─ Speech-to-text (speech tier)
                                          └─ SQLite
```

This document records the invariants a contributor must not break:
identity, text ranges, privacy/erasure, budget reservations and the learning
rules. Operational procedures live in [SELF_HOSTING.md](SELF_HOSTING.md),
the models people choose in [docs/models.md](docs/models.md), and
learning-loop product rules in [docs/learning-loop.md](docs/learning-loop.md);
where those documents describe setup or mechanics, they are the owning
source and this file keeps only the architectural guarantee.

## Principles

- **Local first, cloud on request.** Stage 0 rule-based checking runs in the browser. The server supports detection of changed sentences after a typing pause; generation remains an explicit action.
- **The model proposes, code decides.** Models return corrected sentences or replacement fragments; positions, diffs and validity checks are computed by deterministic code.
- **Help is not knowledge.** An accepted suggestion is recorded as assisted use. Only an unprompted later attempt counts as the learner producing the expression.
- **Hosted model calls are budgeted in advance.** A cost reservation is made before the call and settled after it. BYOK calls still use the reservation path, but unpriced models have no local money bound.

The detector API returns category probabilities for changed sentences and creates no suggestion. An explicit generator action requests a whole-sentence correction; the existing deterministic diff then builds the suggestions.

## Portable learning logic

New learning rules and state transitions must be pure TypeScript: they must not
import Next.js or a database driver. Keep them in a portable learning core
that accepts typed inputs and returns typed results. One thin persistence layer
maps that core's data to SQLite; route handlers handle HTTP only and call that
layer. Existing server logic can move toward this shape incrementally, but new
learning behavior follows it from the start.

## Text and ranges

The client normalizes text with `normalizeText` (NFC, `\n` line endings) before checking or sending it. Ranges are UTF-16 indices into that normalized text. A suggestion carries the original fragment and can be applied only if `text.slice(start, end) === original`; otherwise it is stale and discarded. Edits that change numbers, negation or names are flagged `meaningChange` and are never applied in bulk.

## Identity

Every API action requires an authenticated learner. Hosted and self-hosted web
access have no default learner; their guest flow uses
`POST /api/access/guest`. When configured, Turnstile is verified on the server
before enrollment. Production enrollment refuses missing verification keys.
The configurable daily guest cap (default three, maximum fifty) uses IPv4 addresses
and IPv6 /64 networks. Desktop enrollment also has a global rolling hourly cap
(default twenty) and a per-network hourly cap (default three), both counting only
desktop enrollments. The daily IP cap counts both web and desktop enrollments.
Enrollment sources are persisted; existing rows default to web. Limits are recorded atomically in
SQLite; only an explicitly trusted proxy can supply `CF-Connecting-IP`.

The desktop app runs the server on loopback with
`GLOSSY_EMBEDDED_LOCAL_MODE=true`. In this mode, SQLite stores one stable
learner ID per app-data database. The local session route skips guest
enrollment, Turnstile, IP/hourly enrollment limits and per-learner daily
quotas. A separate computer has a separate database and learner. The engine
database is stored in the operating system's application-data directory, never
in the signed app bundle. The daily and period hosted-spend ceilings and AI
switch still apply.

The embedded server is bound to `127.0.0.1`; the desktop app waits for its
health route before creating a session or opening the editor. A normal web
server keeps the guest enrollment and quota rules above.

`POST /api/access/byok` accepts a transient OpenRouter key header to create or
upgrade a BYOK learner. The server first asks OpenRouter about the key with its
free key-information request: a refused key is not accepted, and a key that could
not be checked is accepted with a note. The key is not stored or logged: the browser sends it again with
each request that needs a model, and `providerAccessForRequest` accepts it only
while the learner has no saved keys and never in embedded mode. AI Settings tests
provider keys before storing them encrypted per learner and provider. Funding
can move only from hosted to BYOK; request headers cannot move it back to the
operator's keys. Historic ledger rows retain their original funding source.
`POST /api/access/signout` revokes the current session so an invite can be opened
with a different account. Guest enrollment is rate limited outside embedded
local mode.

`src/proxy.ts` checks who sends every request that changes something, before any
route runs (`isAllowedSender` in `src/server/auth/origin.ts`). It lets in this
site's own pages, the Mac app's HTTP client, and the browser extension for the
listed calls it makes. Other sites and sibling subdomains get a 403. A new
changing call of the extension must be added to that list.

- `GET /join/{token}` only shows a page with a Continue button, so link previews and scanners cannot spend an invite. The button posts to `/join/{token}/continue`, which redeems the invite, creates a learner and a session, sets a host-only session cookie (httpOnly, Secure in production, SameSite=Lax; development names include the port) and answers 303 to `/`. That POST must be same-origin (`Sec-Fetch-Site`, `Origin`), and an existing learner receives the upgraded allowance without losing history or changing BYOK funding.
- Session and invite tokens are random 32-byte values; only their SHA-256 hashes are stored. Sessions renew for 365 days on use; `/api/me` refreshes the browser cookie.
- Every learner-owned row has `learner_id`, and every query filters by the learner from the session.
- `npm run invite -- --label <name> --uses <n> --profile <pilot|owner>` prints an invite link.

## Budget

Three independent limits protect hosted credits: per-learner daily quotas by
kind (operations for proofreading, detection and evaluation; seconds for
speech), an instance-wide daily spend ceiling (`DAILY_BUDGET_USD`, UTC) and a
persistent period ceiling (`PERIOD_BUDGET_USD`) that counts all hosted ledger
history so a restart or UTC-day change cannot reset it. Profile limits, the
role-to-kind mapping, funding expiry and defaults are owned by
`src/server/config.ts` and [Daily quotas](#daily-quotas);
operator setup is in [SELF_HOSTING.md](SELF_HOSTING.md#4-kill-switch-and-budget).
The embedded desktop learner has no per-learner daily quota but remains subject
to the instance ceilings and the AI switch.

Before a hosted model call, `reserve()` runs in one `BEGIN IMMEDIATE`
transaction: it checks the kill switch, the learner's quota and
`reserved + actual + maxCost <= ceiling`, then inserts a reservation. `maxCost`
bounds the call from bounded input, the role's explicit output cap and the
configured price with a safety margin (`src/server/models/prices.ts`). After
the call, `settle()` charges a positive provider-reported cost when available;
a missing, zero or unknown outcome retains the bound, and `closeFailedCall()`
frees it for a call that was never sent or that the provider refused. Realtime speech reserves
audio in blocks before opening or extending its stream and settles at its
bound. Retries are new reservations. When a limit is reached or
`AI_ENABLED=false`, cloud features report `ai_disabled` or `budget_exhausted`
and the editor keeps working with local checks.

The mandatory transport in `src/server/budget/provider-request.ts` checks the
stored reservation and consumes a durable one-time dispatch claim before any
provider network request. Calls without a reservation, duplicate dispatches,
under-reserved inputs, changed funding, expiry, a disabled switch or any ledger
failure refuse the request; model adapters cannot bypass it. (See
[Portable learning logic](#portable-learning-logic) for the same
deterministic-boundary principle in learning code.)

BYOK calls bypass hosted daily quotas and instance dollar ceilings, but still
pass the kill switch, request-size and role limits and the reservation
transport; each ledger row keeps its immutable funding source so hosted and
visitor costs stay separate. A missing, failed or refused visitor/BYOK key
never falls back to operator-funded access or credentials. A model on a private address runs only in embedded mode or at an address listed in `GLOSS_LOCAL_MODEL_ADDRESSES`; the server rechecks this on every request and pins the resolved IP. `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` alerts and
`npm run spend:report` are operational; the token is never logged and
notification errors do not change request results.

Provider keys added through AI Settings are sealed with AES-256-GCM and bound
to the learner and provider. Plaintext is read only by server code for a
request to that provider; it is never returned by an API or written to logs.
Forgetting a key preserves the workspace and disables calls that need that
connection. A missing key never falls back to the operator's credentials.
Unexpected exceptions are logged without their message or stack, which could
contain sensitive data.

## Data model (stage 1)

```text
learners            id, display_name, quota_profile, created_at, deleted_at
invites             token_hash, label, quota_profile, max_uses, uses, expires_at, created_at
sessions            token_hash, learner_id, created_at, expires_at
settings            key, value                      -- e.g. ai_enabled
check_runs          id, learner_id, request_id UNIQUE(learner_id, request_id), text_hash,
                    text_length, provider, model, status, latency_ms, created_at,
                    serving_provider, settled_cost_micros
suggestions         id, check_run_id, learner_id, start, end, original, replacement,
                    category, reason, meaning_change, status, decided_at
usage_reservations  id, learner_id, kind, request_id UNIQUE(learner_id, kind, request_id),
                    units, max_cost_micros, actual_cost_micros, status, created_at, settled_at
```

Money is stored in micro-dollars (integers). Dates are UTC ISO strings; "today" for quotas and the ceiling is the UTC day. The learning day starts at the person's own midnight (`src/server/learning/day.ts`).

## API (stage 1)

| Route | Purpose |
|---|---|
| `GET /join/{token}` | Invite page (does not redeem) |
| `POST /join/{token}/continue` | Redeem invite, start session |
| `GET /api/health` | Liveness: the database opens and migrations are applied |
| `GET /api/meta` | Server version, API version and the oldest client versions it works with; no session needed |
| `GET /api/me` | Learner, quotas, whether cloud features are available |
| `POST /api/detect` | Classify changed sentences for correction, clarity and word choice |
| `POST /api/proofread` | Cloud proofreading of the current text |
| `POST /api/learning` | On-request opportunities to use the learner's words; the web editor's Learning tab uses it |
| `GET /api/learning/journal` | Download the authenticated learner's learning journal as JSON |
| `POST /api/learning/journal` | Merge a bounded JSON journal file into the authenticated learner's journal |
| `POST /api/expressions/writing` | Record deterministic, unassisted real-writing matches |
| `POST /api/onboarding/level` | Store the CEFR level chosen on the Level step |
| `GET /api/onboarding/word-check` | The Word check round with its served answers and the stored level |
| `POST /api/onboarding/word-check` | Store Word check answers and the level estimate |
| `POST /api/suggestions/{id}` | Record accepted, rejected or stale |
| `POST /api/mistakes`, `DELETE /api/mistakes` | Count an accepted correction as a mistake; take it back on Undo |
| `GET /api/grammar`, `POST /api/grammar/{id}/hide` | Grammar points and "Not for me" |
| `GET /api/practice/sessions/{id}/grammar`, `POST /api/practice/grammar/{id}/answer`, `.../skip` | The session's one rewrite task |
| `POST /api/words/{id}/less-often` | Rest one word for 30 days; `POST /api/words/{id}/undo` takes it back |
| `GET /api/words/edge` | Words to try today, for the line under the writing field |

### Versions and updates

The website, the extension and the Mac app are released separately, so any two
versions can meet. `src/server/version.ts` holds the API version and the oldest
client versions the server accepts. The Mac app and the extension read
`GET /api/meta` when they connect, compare it with the range they support
(`desktop/src-tauri/src/compat.rs`, `extension/lib/compat.mjs`) and name the one
thing to update. A server without the route counts as compatible.

Both clients send `X-Gloss-Client: desktop/0.1.0-alpha.1 (macos-arm64)` or
`extension/0.1.0-alpha.1 (chrome)`. The server stores only the product name with
a check; the version and platform are neither stored nor logged. A header with
only the product name is still understood.

New migrations are applied in one transaction, so a failure leaves the database
to the previous version. A database with a migration the build does not know
belongs to a newer version: the server exits without changing it, and the Mac
app turns the exit code into a sentence. In embedded local mode an existing
database is first copied next to itself without the text of writing checks,
the sentences behind accepted corrections and provider keys; see [docs/restore-a-backup.md](docs/restore-a-backup.md).

Request and response schemas are in `src/shared/contracts.ts`. Errors use `{ error: { code, message } }` with a short learner-safe message.

`POST /api/detect` accepts 1–8 hashed sentences with at most 6,000 UTF-16 text units total and optional local-rule ranges. Its response contains probabilities only; `detect_runs` retains a fingerprint and decisions, not sentence text. Detector calls use their own `detect` quota. `/api/me` reports hosted AI disabled when the hosted OpenRouter key is missing or malformed; BYOK availability uses the learner's saved provider key and the global kill switch.

## Models, quotas and cost accounting

Which model a person should pick is in [docs/models.md](docs/models.md), and what
each provider offers in [docs/providers.md](docs/providers.md). Model
IDs, prices and provider rules live in `src/server/models/catalog.ts` and
`prices.ts`; nothing else talks to a provider.

- A role (`src/server/models/roles.ts`) fixes tier, `max_tokens`, sampling and time limit; speech roles fix duration and price bounds. The model proposes, deterministic code decides positions, diffs, verdicts and schedules.
- Each role maps to a task (dictation, writing, practice, answers). A learner saves a main model and one optional fallback per task; Answers follows Practice until set. The fallback is tried once, when the main model hits a limit or stops answering.
- Hosted text jobs use the operator's OpenRouter account (`OPENROUTER_FAST_MODEL`, a priced table entry or a `gpt-oss-120b` route); hosted speech uses the Meta API. A missing key switches the jobs off.
- Hosted calls require a known price and a reservation made before the call and settled after it. BYOK calls use the same path without a pinned price (unpriced cost is shown as unknown), are bounded by the AI switch, request-size and role limits and three active calls per learner and connection, two of them text checks, and skip hosted quotas and spending ceilings.
- Provider usage is normalized in `src/server/usage/index.ts`. Every attempt is one request in Usage; a model without a published price never counts as zero.
- Adapters do not retry ordinary failures. One exception: if a provider refuses a setting, the request is repeated once without it (twice at the person's own server, which may refuse without naming the setting), in the same reservation and keeping the output limit and zero-retention fields.
- Models with hidden reasoning are asked for little of it on text checks, practice and light jobs (`effort.light` in the catalog), because a person waits for the answer. A server at the person's own address is asked for `low`; when it refuses the field, the request is repeated without it, and that is remembered until gloss stops.
- Connections to model providers stay open for 60 seconds (`src/server/models/connection.ts`). The address of a person's own server is checked for every request, also on an open connection.
- `npm run check:providers -- --dry-run` shows the live provider check; with keys in environment variables it sends one real request of each kind and stops before $0.045.

Learner text goes to a model only for the task the learner invoked, as delimited
data, with only the fields that task needs. Models have no tools; every answer
must match a strict schema and is parsed with Zod. Learner text is not logged and
learners never see raw provider errors. A check sends the changed sentences;
proofreading may add up to eight of the learner's words and meanings, the
editor's Learning view up to 30. Answer review gets the task type, target, meaning
and answer; choice and recall answers are checked in code. A practice translation
gets the word, its meaning and the language. Extension requests use the same
routes and never send the page address, title or referrer.

### Daily quotas

Daily limits per learner (`src/server/config.ts`). Proofreading and dictation
editing count as `proofread`; sentence detection and saved-expression suggestions
as `detect`; exercise generation, quality checks, translations and word meanings
as `practice` (a round needs at most 56 units); answer evaluation as `evaluate`;
audio as `asrSeconds`, rounded up to whole seconds.

| Profile | `proofread` | `detect` | `practice` | `evaluate` | `asrSeconds` |
|---|---:|---:|---:|---:|---:|
| `guest` | 30 | 30 | 112 | 3 | 300 |
| `local` | 30 | 150 | 280 | 40 | 300 |
| `pilot` | 20 | 100 | 280 | 12 | 180 |
| `owner` | 200 | 200 | 560 | 100 | 1800 |

`local` applies only to guest access on a loopback server.

### Visitor keys

A visitor can start a BYOK workspace with an OpenRouter key
(`POST /api/access/byok`). The key stays in the browser and arrives in
`X-Gloss-Provider-Key` with each request; the server never stores or logs it. It
counts only for a BYOK learner without keys saved in AI Settings, never in the Mac
app's engine, and uses the default OpenRouter models. Keys saved in AI Settings are
tested, then encrypted with AES-256-GCM per learner and provider; the secret is
`GLOSSY_KEY_SECRET` or a generated file beside the database. A missing or failing
visitor key never falls back to the operator's credentials.

OpenRouter requests carry no data rule for text and `data_collection: "deny"` for
speech. With **Zero data retention** on, every request carries `provider.zdr: true`
and the deny rule, and `provider-request.ts` refuses one without them. A
`@preset` model sends no `provider` block, so the preset's own rules apply.

### Local models

The server calls only addresses in `GLOSS_LOCAL_MODEL_ADDRESSES`; the Mac app
allows this computer and the local network. Plain `http` is accepted only for
private addresses, and link-local and cloud metadata addresses are refused. No
`Authorization` header is sent without a key. Quotas and spend caps do not apply,
`AI_ENABLED=false` still does. gloss waits up to 75 seconds; dictation editing
keeps its short limit.

### Practice answers

Open answers go to `src/server/practice/output-evaluation.ts`; the model returns a
checklist and code computes pass, almost or fail. The call is given up after 14
seconds and the answer is shown as not checked. The answer is wrapped in
`<answer>` tags and treated as data. A generated task that fails the quality check
is not shown (log line `practice task not shown`, without learner text), and code
finds every form of the practiced word. A task not ready within two seconds (six at
round start) is replaced by a starter task. Prompt versions and hashes are pinned by
`tests/server/proofread-prompt-version.test.ts`; see [`eval/README.md`](eval/README.md).

## Realtime dictation

The desktop bridges to Meta through same-origin HTTP routes. `POST
/api/speech/stream` starts a session, sequenced binary `POST
/api/speech/stream/{sessionId}/audio` requests carry raw mono PCM16, `GET
/api/speech/stream/{sessionId}/events` long-polls `Ready`, cumulative `Partial`,
`Final` and `Error` events, and `POST .../stop` or `.../cancel` ends the session.
Stop names the last audio sequence; the server drains through it, sends Meta's
`endStream` frame and reads through close code 1000. Cancel drops pending events.

Only the Node server connects to `wss://api.meta.ai/v1/asr/realtime`. It sends
`authorization.accessToken` in the first WebSocket JSON frame (never an HTTP
Authorization header), uses `PUSH_TO_TALK` and `CUMULATIVE`, and accepts 16 or
24 kHz PCM16. Provider partials replace one another; a final transcript is
cleaned once after a normal close, with the raw transcript used when cleanup is
unavailable. Existing `/api/speech/dictate` and `/api/speech/transcribe` batch
routes remain available. Connected speech providers determine whether BYOK
dictation can stream or transcribes after stopping. The transcript editor has
its own Writing model selection, shared deadline and fallback to the raw text.

Dictation is edited once, after the final transcript: **Clean up** keeps grammar
and wording, **Fix grammar** and **Rephrase** change more, **Custom** follows the
person's own instructions; each mode's prompt can be edited. One deadline covers
the main model and fallback, the output token limit is 2,048, and if editing is off,
late or refused by the output guard the transcript is inserted as spoken. Batch
speech (`/api/speech/transcribe`, `/dictate`) takes one WAV of at most 60 seconds
and 3 MB; audio stays in memory and is dropped.

`GET /api/ai-settings/dictation-editing` returns the selected mode and the
effective prompt of each mode. `PUT` can update one mode's prompt and the
selection in one transaction. The learner settings hold the selected mode;
`dictation_editing_prompts` holds one row per edited mode. Saving an empty
prompt or the default removes that row. Custom requires a prompt while selected.

The stream role, `dictation_stream_asr`, has an audio-time cost bound rather
than a token limit: Meta's realtime handshake exposes no output-token setting.
It reserves audio in 10-second blocks with the configured safety margin,
clamped to the learner's remaining daily `asrSeconds` quota (`src/server/config.ts`),
and settles successful blocks at the reserved bound because the protocol does
not report billable cost. The transcript cleanup role separately reserves its
own output cap. Quotas and reservation limits are owned by
[Daily quotas](#daily-quotas).

Sessions, event cursors and audio queues live in a process-global registry so
all Next route bundles in one Node process share them. A multi-process deployment
needs sticky routing or a shared stream registry. The dictation service depends
on a provider-neutral connection and event contract, implemented here by the
Meta adapter. Each process holds at most 72 stream sessions total and allows at
most eight active streams. New starts can evict cancelled, failed or
acknowledged sessions to free a slot; an unacknowledged `Final` stays available
until acknowledged or its ten-minute expiry. If no slot can be freed, start is
rate limited before reserving budget. Each endpoint rechecks the learner
session and origin; the server bounds frame size, audio lead, duration and
pending events. Provider errors, keys and transcripts are never logged.

Finished dictations can add `independent_speaking` evidence for the authenticated
learner's saved expressions. Matching uses the raw transcript, before cleanup,
and the current speech adapters expose no reliable language result, so a
conservative English text check rejects ambiguous or short speech. Non-Latin
speech is rejected, as are Latin-script non-English fixtures; the check is a
heuristic and can miss English uses. No extra model call is made.

Both routes use Next's `after()` to run best-effort work after the response:
the batch response or the stream response containing `Final`. The desktop stops
polling on `Final`, so no later acknowledgment is required. The callback
rechecks the same learner and abort signal; a cancelled stream yields no
evidence. Registration and database failures are swallowed without logging
content. If the process ends before the callback, evidence can be lost. Only
expression identities, event kind, recording identity and time enter the
journal, never audio or transcript text. A batch recording uses the SHA-256 of
its canonical WAV bytes; a stream uses its recording ID. Replayed recordings
are idempotent per learner and expression.

The embedded engine can keep the original and inserted transcript in the
same local history entry with its editing level. The text erasure epoch
fences history writes from dictations in flight during **Forget my texts**.
Turning history off stops new entries. A separate authenticated download
on the embedded engine exports dictation history. Learning journal exports and
automatic database backups omit those transcripts.

## Proofreading

The model does not return independent fragment edits. For each sentence with a
definite mistake it returns the whole corrected sentence, with every fix applied
together, and a short note per fix. Optional style and expression suggestions
travel separately as `improvements` and are never mixed into the correction.
In the same answer, `rewrites` holds a clearer version of each sentence that is
heavy, unclear or unnatural, with a reason. There is no second request.

The server compares each original sentence with its corrected version word by
word (deterministic code in `src/server/proofread/diff.ts`), merges differences
that depend on each other (at most one word between them), and turns each
difference into one `error` suggestion. A note labels a difference by the words it
shares with it. Applying every error suggestion of a sentence, in any order,
gives exactly the corrected sentence, so checking the corrected text again finds
nothing new. A sentence is kept with all of its fixes or none. Improvements are
located as exact fragments of the original and dropped when they overlap an error
fix.

A rewrite becomes one `style` suggestion over its whole sentence, in English
only. The model starts from the corrected sentence, and
`src/server/proofread/rewrites.ts` drops a rewrite that changes numbers, names,
negation, strength ("must", "should", "may"), doubt, politeness, people, time or
a link, or that differs by a word or two only. When in doubt it is dropped.
Clients recognize a rewrite by its range (`isSentenceRewrite`). In the list,
`mergeCheckSuggestions` keeps the rewrite after the corrections of its sentence.
Words to learn wait while the sentence has a mistake. Other words for a part of
a correct sentence are not shown. Before a client shows a rewrite, `AdviceCheck`
(`src/shared/writing/advice-check.ts`) runs its text through the check on the
device: a mistake in it is fixed or the rewrite stays hidden, also for an answer
that was stored earlier. Which findings of the device check are mistakes and
which are advice is decided in one place, `src/shared/writing/local-lint.ts`.
Only mistakes make the red number of the field badge. Accepting a rewrite
replaces the whole sentence in one step. Accepting a correction keeps the
separate rewrite: `derive` moves it onto the updated sentence without a
request. Dismissing a rewrite hides every later rewrite of that exact sentence.

A "verify" mode (a server option for re-checking corrected text; no API route
uses it yet) reports errors only: a sentence that comes back unchanged has no
suggestions.

## Keys and card numbers

**Hide sensitive data** (on by default) keeps a sentence with a known key format or
a card number out of model requests (`src/shared/writing/secrets.ts`): keys of
common services, PEM private keys, JWTs, a password in a link and Luhn-valid card
numbers. It does not guess from words or random-looking text, so it can miss a
secret. The website, extension and Mac app apply it before a request; the server
applies it again, stores no finding in sentence memory or examples, and
`provider-request.ts` refuses a text request with one. A dictation with a finding is
inserted unedited; a practice answer with one is refused. Dictation audio is not
checked. Stored in `learners.keep_secrets_from_ai`, changed at
`/api/ai-settings/private-text`.

## Languages to check

A learner chooses which languages writing checks cover. English is always on;
`CHECK_LANGUAGES` in `src/shared/writing/check-languages.ts` lists the rest. The
choice is one row field, `learners.check_languages`, read and changed through
`/api/ai-settings/check-languages` by the website, the extension and the Mac
app. Clients learn it from `settingsRevision`, which names the added languages
after a `+`.

`src/shared/writing/checked-text.ts` uses the choice (see
[What is checked](#what-is-checked)). Dictation and translation do not use this
setting.

## What is checked

gloss checks sentences the person wrote in English, or in a language they
added. `checkedText` in `src/shared/writing/checked-text.ts` is the only place
that decides this. The website, the extension, the Mac webview and the server
call it, before any request and without a model. Rule findings, model requests,
counts, underlines, Fix all, advice and uses of the learner's words follow it.

- `text-blocks.ts` finds what is not prose: code in any form, data, logs,
  commands with their output, formulas and quoted mail. A line is judged first,
  then its block, so a comment or a string in a script belongs to the script.
  Prose right before and after a block stays prose.
- `program-output.ts` finds what programs print and read as settings when the
  command above it is missing, and postal and contact blocks. It looks at the
  build of the lines (columns, paths, versions, counts with units, keywords in
  capitals), not at names of tools. One such line needs another beside it unless
  only a program could have written it. A line in the form of a sentence that
  could be a person's stays checked: losing it is worse than checking output.
- `check-languages.ts` reads the language of a sentence. English needs a sign:
  about a third of its words must be English ones (`english-words.ts`). A
  sentence that says too little follows its neighbors in the same paragraph, and
  without them it is not checked.
- Links, paths, names, ids and inline code inside a sentence
  (`inline-items.ts`) stay as written.
  The words around them are checked. A fix that changes one is dropped, on the
  device and on the server.

The server repeats the decision, so an older client spends nothing on code. When
a request names single sentences without the text around them, the server
refuses only what is clear by itself. Left-out sentences are answered with no
fixes and are never stored in memory. The corpus in
`tests/fixtures/checked-text` measures both kinds of mistake.

## What counts as the same sentence

An answer is kept per sentence text, so every client and the server must split
and compare text the same way. `splitSentences` also ends a sentence at a period
followed by a small letter (except after abbreviations); otherwise typing the
next sentence without a capital would send the finished one again. Sentences that
differ only in the kind of space are the same sentence (`plainSpaces`).

A large text that nobody typed does not go to AI by itself
(`src/shared/writing/large-text.ts`, used by `SentenceCheckSession`). Each surface
reports every version of a field with `observe`. When more than 2000 characters
that appeared at once are in the field, their sentences wait until the person
presses **Check with AI** (`letThrough`). Checks on the device, answers already in
memory, typed sentences and dictated ones do not wait.

## Two-stage checking in the editor

Stage 0 is the in-browser rule checker with the dictionary spelling rule switched off; it marks grammar and punctuation instantly in Checks. Stage 1 starts when the learner stops typing for about 800 ms. Changed sentence text is sent in batches to `POST /api/detect`, with its SHA-256 hash and the spans Stage 0 already marks. A sentence is identified by the hash of its normalized text, and the answer is cached under that hash, so unchanged sentences are never sent again and sentences that still have pending proofreading suggestions are skipped. Probabilities of at least 0.5 light the AI tab's count indicator. A detected sentence has no proposed edit and adds no underline of its own.

Stage 2 runs when the learner opens AI. Flagged sentences go to the proofreading generator one at a time and the resulting suggestions are placed back at each sentence's position, while other sentences' suggestions stay as they were. There is no per-flag analysis button. The card says "Analyzing…" until the answer arrives. Closing the phone sheet or leaving AI stops the unsent queue. Applying a cloud fix re-checks only the sentence it changed, after every fix, even when another cloud fix is still waiting in that sentence. Leaving the page or switching learner drops the unsent queue, and every detector request is checked against the signed-in learner just before it is sent. When the detector quota is used up or AI is off, automatic scanning stops for the session and the Check with AI button keeps working. Failed detector calls are not repeated for the same sentence.

## Learning rules

The product rules of the learning loop — adding words, practice rungs and
spacing, independent use and statuses, daily-word composition, the learning
journal, and the practice translation language — are owned by
[docs/learning-loop.md](docs/learning-loop.md), and pronunciation by
[Word pronunciation](#word-pronunciation) below. This file keeps only the
invariants a contributor must not break:

- **Help is not knowledge.** An accepted suggestion is assisted use; only an unprompted later attempt counts as productive knowledge.
- Learning state transitions are pure TypeScript in the portable core (see Portable learning logic); persistence is one thin layer, route handlers do HTTP only.
- A session selects words and reserves the day's new-word places in one transaction checked against the request ID; answers update engine state and session item atomically, and a later reaction annotates the answer event without adding productive credit.
- The learning event journal is append-only and replayable in UTC/device/sequence order, so file import can arrive in any order; `word_progress` stays the runtime read cache. Transfer is file-based — no automatic sync.
- The suggestion panel (Checks/AI/Learning tabs) is a controlled component: its host supplies data, callbacks and tab state; it has no session, routing or network dependency of its own.

- **Grammar mistakes.** An accepted correction is one mistake event (no model
  call); the same edit three times in 14 days becomes a practice grammar
  point, "Not for me" hides it until it recurs three times more, undoing a
  correction removes its count, and learner sentence context is kept at most
  30 days and only when its span aligns with the original text.
- **Words to learn while writing.** `readMyWords`
  (`src/server/learning/my-words.ts`) is the one list of the learner's words:
  practice words and saved expressions together. A proofreading request that
  leaves anyway names up to eight of them, today's words first, and the answer
  may offer one per sentence in place of what the learner wrote
  (`src/server/proofread/word-offers.ts` is the deterministic check). There is
  no second model request. A learner without words to learn sends the same
  request as before. A dismissed word rests for 30 days in every text; an
  accepted offer is recorded as help, never as independent use.
- **How many hints show.** Mistakes always show. The shared core
  (`src/shared/writing/check-pipeline.ts`) lets at most two words into a text,
  and marks a hint `quiet` when its sentence already has one or its part of the
  text has three. A quiet hint is in the list and in the counter, without a
  line in the text.
- **Learning in the editor.** The suggestion panel's Learning tab is
  learner-triggered: qualifying current text is sent for expression
  suggestions, results are cached per exact text, a late reply never
  overwrites newer text, and Checks/AI stay usable while it is pending or
  unavailable.
- **Starter set.** Entries are validated on load and by
  `scripts/check-starter-set.ts` (definition length, example containing the
  entry, no duplicates, no hint that leaks the answer; compiled-in target of
  650+ entries, and enough at every level for Word check and a month of
  practice). Frequency data is Google Books Ngram
  under CC BY 3.0 with attribution in `THIRD_PARTY_NOTICES.md`; the curated
  entries are the project's own under the application licence.
- **Journal identity.** Each learner has a stable device ID; an event's ID is
  `deviceId:deviceSeq`, replay orders by UTC/device/sequence, and import
  deduplicates by event ID, rejecting a conflicting payload for a known ID.
- **Words on the edge.** `GET /api/words/edge` serves at most three of today's
  stored daily words still below the independent-use threshold for Active; it
  makes no model call, so the line under the writing field is stable all day.

Starter-set/frequency-band content, word-engine rung mechanics and
grammar-from-mistakes stages are implementation detail of these rules: change
them in the owning code and [docs/learning-loop.md §8–9](docs/learning-loop.md#8-grammar-mistakes-the-editor-learning-tab-and-the-starter-set), not here.

## Onboarding: level and Word check

Onboarding has five steps: Welcome, Level, Word check, Word map and Ready. The
Word map action opens the first practice directly. Goals and topics are not part of onboarding; personal relevance comes
from Word check answers and the learner's own writing and saved words. The
Level step also stores the selected practice-meaning language, or `none`, in
`learners.translation_language`; Settings can change it later.
`learners.level` (`A2`, `B1`, `B2`, `C1`; NULL before the first estimate) is
the single stored level. Two writers feed it, and the rule is:

1. **The Level step sets the starting point.** `POST /api/onboarding/level`
   accepts `{ level }` with a legacy `A2`/`B1`/`B2`/`C1` level or a named
   group (`proficient`, `advanced`, `intermediate`, `elementary`, `unsure`)
   and writes the canonical `learners.level`. The groups map to engine
   levels `C1`, `B2`, `B1`, `A2` and `B1` respectively (`proficient` shows
   `C2` as `Proficient or native`, `advanced` covers `B2–C1`,
   `intermediate` is `B1`, `elementary` covers `A1–A2`); the typed
   definitions, labels, ranges and mapping live in `src/shared/contracts.ts`
   (`ONBOARDING_LEVEL_GROUPS`) for later UI consumers. The response is
   always the canonical `A2`/`B1`/`B2`/`C1` level. The first
   Word check round is built around that choice. It has no GET: the stored
   level travels in the Word check response.
2. **Word check answers refine it.** Every `POST /api/onboarding/word-check`
   recomputes `learners.level` from all answers so far (see the estimate
   below) and overwrites the choice. The explicit choice is therefore only the
   starting point: once the learner has answered, the estimate wins, and a
   later visit to the Level step sets a new starting point for the next round.

A round is frozen once served: a level chosen after the first `GET` moves the
next round, never the current one, so the ids the page already holds keep
answering the same words.

**Word check API.** `GET /api/onboarding/word-check` serves up to 24 curated
starter entries using the current estimate, or the selected starting level
(default `B1`). It uses the level mix in [docs/learning-loop.md §1](docs/learning-loop.md#1-add-a-word-to-practice). Previously answered words and
words the learner already keeps are skipped. Within each level, frequency bands
come first; first-tag and word-or-expression queues rotate, with seeded hashes
breaking ties. The served round is persisted and reused for the learning day. If the
remaining pool cannot satisfy the mix, the round may be shorter.

The response is `{ entries, roundSize, answered, completed, level }`. Every
entry carries `answer`: the answer already recorded for it in this round, or
null while it is still open. So a reload never asks an answered word again - a
finished round comes back with `completed: true` and every entry answered, a
partial one with `answered` up to 24 and only the open entries null. Every row
carries `learner_id`; nothing is shared between learners.

`POST /api/onboarding/word-check` accepts `{ answers: [{ id, answer }] }` with
1 to 24 answers, each id taken from a round this learner was served; any id
from another learner or an invented one rejects the whole request before
anything is written, and the same id twice is rejected. The answer mapping is
fixed:

| Answer | Meaning | Stored |
|---|---|---|
| `use` | I use it | Creates no new practice word; any existing saved word keeps its state. The round row keeps the answer for the estimate and to avoid re-asking. |
| `know_unused` | I know it, I don't use it | Ready to activate (`word_progress.status = 'ready'`) |
| `not_sure` | I'm not sure | Learning |
| `new` | New to me | Learning; it uses a daily introduction place when first selected for a session |

A word the learner already keeps (a saved expression or a starter word) keeps
its own state; the answer records the level evidence but never demotes it. The
response is the new level, the number of answers and counts of `active`
(the "use" answers: known vocabulary, not the Active status of a word),
`ready` and `learning`. A repeated POST is idempotent: the word rows are keyed
by the learner's normalized text and keep their first answer, so no word,
brand-new place or count changes.

**Level estimate.** Each answered word is one line drawn from its curated
level: `use` adds one level, `know_unused` adds nothing, `not_sure` subtracts
one and `new` subtracts two. The estimate is the mean over every word the
learner has answered, rounded down with a tolerance of 0.2 and clamped to A2-C1;
with no answers it is B1. The entry's current curated level counts, so a
corrected level also corrects earlier answers. It is cumulative, so a later round refines an earlier estimate without a
separate history. The rule is deliberately coarse: it separates adjacent
levels and nothing more. It hardly flatters a learner (a mean of 1.7 is B1) and
is documented here so the product can change it in one place.

### Onboarding interface and completion

The interface lives at `/onboarding` and follows the five steps listed above. Only `/practice` checks completion and
redirects an unfinished learner to onboarding. The editor, saved expressions,
extension and dictation remain available independently. Development-only
practice fixtures remain local previews.

The interface submits each answer through the existing Word check API before
moving on. Reloading retrieves the stored round and continues with its first
unanswered entry. Word map places only entries answered `know_unused` on the
line; it does not pretend that a new or already active word is on that edge.
The response optionally includes the curated example sentence. A usable IPA
value renders the pronunciation line; missing pronunciation data is omitted.
Pronunciation uses the existing local voice controller.

`POST /api/onboarding/complete` accepts an empty object and records completion
for the current learner only, after a served Word check round is fully answered.
Completion persists in SQLite and is idempotent. The final button waits for
that response before navigating to `/practice`, which starts the existing
practice session flow. Completion requires no model request.

The word-line illustration is a client component with a bounded dot population,
animation-frame drift, word labels, crossings and an eight-segment closing morph.
It cancels its frames and Web Animations on cleanup. Reduced motion uses a
static arrow and the final progress bar; resizing resets the illustration and
finishes the closing morph immediately. The shared brand lockup uses a teal
tile and a locally served Brygada 1918 font (SIL Open Font License).

## Practice translation language

The Level step stores the learner's chosen meaning language in
`learners.translation_language`; `none` disables translations. Settings can
change the choice through `POST /api/settings/translation-language`. During
practice preparation, a translation is requested only when a language and
English meaning are available and no cached translation exists. The provider
receives the target English word, its English meaning, and the language code and
display name. The translation uses the fast tier, the `detect` quota, and a
per-call cost bound; successful results are cached for reuse.

## Word pronunciation

Single-word expression suggestions can carry American English IPA from the same
budgeted proofreading response. A bounded phonetic-syntax check rejects missing,
invalid or phrase-level data; it does not independently verify the pronunciation.
Nullable IPA persists with suggestions and expressions and is returned with shown
tasks and scored feedback. Missing or invalid IPA is omitted from the interface.

Pronunciation plays only after a click, using an English voice the browser reports
as local. US voices are preferred; another local English accent is labeled when
used. The application does not call a speech-generation provider. Playback is
cancelled and blocked before microphone access, then unblocked when capture ends.
Hidden tasks and unavailable hidden feedback never reveal the word or its IPA.
Scoring rechecks recent reveals under the database lock, so a second preissued
hidden task cannot count as independent recall after another task shows the target.

## Selected text capture

The optional unpacked extension transfers a selection in an editor URL fragment,
never a query parameter. The editor consumes and clears that fragment after
hydration, normalizes plain text, and rejects more than 6,000 UTF-16 units without
truncation. The fragment is not an HTTP request, but the loaded text follows the
editor's normal flows: when cloud detection is available, changed sentences can
be sent to `/api/detect` after the pause; if the text matches a saved expression,
the editor can send it and assisted ranges to `/api/expressions/writing` for
independent-use evidence. Captured text stays in page memory, survives the
initial sign-in, and is cleared when its authenticated learner changes. The
extension stores its configured server origin, the writing-check toggle, host
names where checks are disabled, and the learner's dictionary in local browser
storage. It stores no provider credentials or page text. These settings are not
included in server request bodies; the configured origin selects the server,
while eligible text and ranges follow the flows described above.

One dictionary serves the Mac app, the extension and the editor the app opens.
The engine inside the app keeps it (`dictionary_words`) and answers
`GET` and `POST /api/ai-settings/dictionary`. Every other server answers "not
found", and the extension asks loopback addresses only. Dictation editing can
send up to twelve dictionary spellings relevant to the transcript to the
selected model. The first time two lists meet, both are copied
aside in the browser and then joined; after that the list in the app counts, and
changes made while it is closed are sent when it answers. Fixes that respell
a dictionary word are removed where they are shown, whether they come from the
rules on the device or from a model (`src/shared/writing/dictionary.ts`).

Light or dark is chosen in the app (**General → Appearance**). The app applies
it to its own windows and tells the engine, which keeps it in memory for
`/api/ai-settings/appearance`; pages of the engine and the extension follow it.

## Recovery and retention

Task generation claims a durable learner/request row before any paid work. A
generation token fences late workers after a stale claim is recovered. Explicit
retries after a failed generation get a new paid reservation; previous unknown
charges remain counted. Saving the task and completing the claim is atomic.

Proofreading and detection keep checked sentences until the learner uses
**Forget my texts** or deletes their account. Each learner keeps the 50,000
most recently used full answers. Older answers are compacted to keyed marks
that remember a check without preserving its fixes. The key covers the
normalized sentence, checking mode, prompt and schema, and the selected
provider and model. Detector keys also cover sorted, merged local UTF-16
ranges. Changing model settings preserves earlier answers. Hits and checked
marks reserve no budget. Proofreading revalidates fixes and issues fresh
suggestion IDs on a new check run.

After a verified application, the client derives the new sentence's answer
from the previous one and tells the engine which exact ranges changed. The
engine rebases surviving fixes if it holds the source answer. A dismissal uses
a keyed identity for the fix and exact sentence, independent of settings.
A dismissed rewrite has one identity per sentence, whatever its wording.
Dismissals have no age or count limit. Open clients hiding or showing fixes
share a revision and read only changed keys to synchronize their display.
These operations require neither model calls nor budget reservations.

When the proofreading prompt changes, answers of the version before it stay
readable. A memory-only lookup returns them and lists their positions in
`outdated`. The client shows them and adds such sentences only to a request that
leaves anyway and has room; the server then replaces each answer once.

The database holds keyed identifiers and AES-GCM ciphertext. Each row's
encryption key also depends on the input sentence. The separate cache key is
created beside the database. A person who obtains both files can test a guess
at an exact sentence and read its cached result. Losing the cache key makes
the rows unusable, and startup removes them.

Readable proofreading fragments and request replay data expire after 24
hours. A running server sweeps at startup, on writes and every 15 minutes.
Local dictation history has no expiry and stays until the learner deletes it.
The server keeps usage counts and deliberately saved practice expressions.
**Forget my texts** clears the learner's writing fragments, full answers
(including derived answers), checked marks and dismissals, dictation history
and the sentences kept behind grammar corrections (a grammar point keeps its
rule, short phrase and progress), and advances an epoch. Earlier requests cannot dispatch, return cached
suggestions or add writing results under the new epoch. Already admitted
provider calls still settle. A positive epoch requires a fresh edit with
known provenance or an explicit check before a client can send editor text.
Mac Accessibility observations do not establish typing provenance. After
forgetting, those fields need an explicit check, and changes to the observed
field remove its existing authorization.

The server records its physical erasure work in the same transaction as the
wipe. Completion requires SQLite secure deletion and a successful truncating
checkpoint. A reader holding a snapshot can delay that checkpoint, and the
server retries at startup and every minute. The one-time upgrade vacuums the
database to remove remnants written by older versions. Existing backups,
provider copies and storage-device remnants are outside the guarantee.
An offline server resumes its pending erasure when it starts.
