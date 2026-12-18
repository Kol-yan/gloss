# Architecture

gloss is one Next.js application with a SQLite database on a persistent disk. The same Docker image runs the hosted instance and self-hosted installs.

```text
Browser                                   Server (Next.js route handlers)
├─ Editor + rule checker (WASM worker)    ├─ Session and invites
│   local suggestions, never uploaded     ├─ Budget: quotas + daily spend ceiling
├─ Practice: writing and voice            ├─ Proofread, practice situations (fast tier)
└─ History                                ├─ Evaluation of answers (smart tier); dictation clean-up (fast tier: gpt-oss-120b)
                                          ├─ Speech-to-text (speech tier)
                                          └─ SQLite
```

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
upgrade a BYOK learner. That endpoint does not store the key. AI Settings tests
provider keys before storing them encrypted per learner and provider. Funding
can move only from hosted to BYOK; request headers cannot move it back to the
operator's keys. Historic ledger rows retain their original funding source.
`POST /api/access/signout` revokes the current session so an invite can be opened
with a different account. Guest enrollment requires a same-origin request and is
rate limited outside embedded local mode.

- `GET /join/{token}` only shows a page with a Continue button, so link previews and scanners cannot spend an invite. The button posts to `/join/{token}/continue`, which redeems the invite, creates a learner and a session, sets a host-only session cookie (httpOnly, Secure in production, SameSite=Lax; development names include the port) and answers 303 to `/`. That POST must be same-origin (`Sec-Fetch-Site`, `Origin`), and an existing learner receives the upgraded allowance without losing history or changing BYOK funding.
- Session and invite tokens are random 32-byte values; only their SHA-256 hashes are stored. Sessions renew for 365 days on use; `/api/me` refreshes the browser cookie.
- Every learner-owned row has `learner_id`, and every query filters by the learner from the session.
- `npm run invite -- --label <name> --uses <n> --profile <pilot|judge|owner>` prints an invite link.

## Budget

Three independent limits protect the operator's API credits:

1. **Per-learner daily quotas** by kind: `proofread`, `detect` and `evaluate` count operations; `asrSeconds` counts audio seconds. Each profile sets all four limits (`QUOTA_PROFILES` in `src/server/config.ts`). Proofreading and dictation clean-up count as `proofread`. Detection, Learning suggestions, practice-pool generation, practice quality checks and practice translations count as `detect`. Practice-task construction and answer evaluation count as `evaluate`.
2. **A daily spend ceiling** for the whole instance (`DAILY_BUDGET_USD`, default $5, UTC).
3. **A persistent period ceiling** (`PERIOD_BUDGET_USD`, default $25). All hosted ledger history counts, so a restart or UTC day change cannot reset it.

The public `guest` profile has 30 proofreading operations, 30 `detect`
operations, three `evaluate` operations and 300 audio seconds per UTC day. When
the operator explicitly enables guest access on a loopback-only local server,
new guest sessions use the `local` profile: the same limits except 150 `detect`
operations. Operator funding expires at `OWNER_FUNDED_UNTIL` when explicitly
configured; there is no default expiry. After a quota, ceiling or expiry, the
action points to Settings so a visitor can use their own key.

The embedded desktop learner has no per-learner daily quota. It remains subject
to the instance-wide daily and period spend ceilings and the AI switch.

Before a hosted model call, `reserve()` runs in one `BEGIN IMMEDIATE`
transaction: it checks the kill switch, learner quota and
`reserved + actual + maxCost <= ceiling`, then inserts a reservation. For hosted
text, `maxCost` uses bounded input size, the role's explicit `max_tokens` and
the configured price with a 1.25 safety margin, as defined in
`src/server/models/prices.ts`. BYOK calls bypass hosted dollar ceilings, and
unpriced BYOK models have no local money bound. Batch audio is limited to 60
seconds per request. Realtime dictation reserves audio in 10-second blocks
before opening or extending its Meta stream; unknown, cancelled or disconnected
blocks remain counted at their bound.
After a hosted text call, `settle()` uses a positive provider-reported cost
when available; missing or zero cost retains the bound.
Realtime speech blocks settle at their reserved bound. Retries are new
reservations.

When the ceiling is reached or `AI_ENABLED=false`, cloud features report `ai_disabled` or `budget_exhausted` and the editor keeps working with local checks.

The mandatory transport in `src/server/budget/provider-request.ts` checks the
stored reservation and consumes a durable one-time dispatch claim before any
provider network request. Calls without a reservation, duplicate dispatches,
under-reserved inputs, changed funding, expiry, a disabled switch or any ledger
failure refuse the network request. Model adapters cannot bypass this transport.

`TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, when both are configured, send
asynchronous operator alerts through the Telegram Bot API at 50%, 80% and 100% of
the daily cap and a guest-enrollment burst alert; the token is never logged.
Notification errors do not change request results. `npm run spend:report` prints charged daily and period
spend by role plus guest counts.

BYOK reservations have no gloss daily usage quotas and do not count toward the
operator's daily or period dollar ceilings. The global kill switch,
request-size limits, role deadlines and one-fallback limit still apply. Calls
are capped at two active requests per provider connection; there is no BYOK
per-minute reservation cap. Quota responses mark BYOK as `unlimited`; the web
UI hides the old usage counters. Numeric quota fields remain parseable by older
clients and do not impose a server-side BYOK limit. Each ledger row records its
immutable funding source, so hosted and visitor costs stay separate.

Provider keys added through AI Settings are sealed in the database with
AES-256-GCM and bound to the learner and provider. The plaintext is read only by
server code for a request to that provider; it is never returned by an API or
written to application logs. Forgetting a key preserves the workspace and
disables calls that need that connection. A missing key never falls back to the
operator's credentials. Unexpected exceptions are logged without their message
or stack, which could contain sensitive data.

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

Money is stored in micro-dollars (integers). Dates are UTC ISO strings; "today" for quotas and the ceiling is the UTC day.

## API (stage 1)

| Route | Purpose |
|---|---|
| `GET /join/{token}` | Invite page (does not redeem) |
| `POST /join/{token}/continue` | Redeem invite, start session |
| `GET /api/health` | Liveness: the database opens and migrations are applied |
| `GET /api/me` | Learner, quotas, whether cloud features are available |
| `POST /api/detect` | Classify changed sentences for correction, clarity and word choice |
| `POST /api/proofread` | Cloud proofreading of the current text |
| `POST /api/learning` | On-request opportunities to use saved expressions |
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
| `GET /api/words/edge` | Words to try today, for the line under the writing field |

Request and response schemas are in `src/shared/contracts.ts`. Errors use `{ error: { code, message } }` with a short learner-safe message.

`POST /api/detect` accepts 1–8 hashed sentences with at most 6,000 UTF-16 text units total and optional local-rule ranges. Its response contains probabilities only; `detect_runs` retains a fingerprint and decisions, not sentence text. Detector calls use their own `detect` quota. `/api/me` reports hosted AI disabled when the hosted OpenRouter key is missing or malformed; BYOK availability uses the learner's saved provider key and the global kill switch.

## Models

Text calls use one OpenAI-compatible adapter for the existing Meta and
OpenRouter paths and enabled compatible providers. A role fixes its output
token cap, input cap and time limit. Hosted calls still require a locally known
price and retain their cost reservation. BYOK calls do not require a pinned
model or recorded price; their provider cost is reported when available and is
otherwise labelled unknown. BYOK task preferences live per learner and contain
primary and optional fallback model choices for Dictation, Writing and Practice.
Roles map to a default task and one role may override that mapping. Provider and
model facts come from the verified catalog. Gemini uses the shared
OpenAI-compatible adapter at Google's documented endpoint; its usage format and
prices remain unknown until verified.

| Task | Hosted-funded | BYOK selection |
|---|---|---|
| Dictation | Existing Meta/OpenRouter speech path | Per-learner primary and optional fallback choice; speech adapters remain on the existing path |
| Writing | Operator's configured fast route | Per-learner primary and optional fallback choice |
| Practice | Meta's configured smart route | Per-learner primary and optional fallback choice |

| Role | Tier |
|---|---|
| Sentence detection | fast |
| Saved-expression opportunities | fast (2048 output tokens, detect quota) |
| Proofreading | fast |
| Practice situations (`build_practice`) | fast (evaluate quota) |
| Practice exercise-pool generation | fast (4096 output tokens, detect quota) |
| Practice quality checks | fast (2048 output tokens, detect quota) |
| Practice translations | fast (2048 output tokens, detect quota) |
| Evaluation of learner answers | smart |
| Dictation clean-up | Writing task (2048 output tokens) |
| Speech-to-text | Speech tier (`meta/muse-voice-transcribe-1.0` for visitors) |

The fast tier asks OpenRouter for strict `json_schema` output, low reasoning,
an explicit `max_tokens` and supported parameters. OpenRouter includes usage
automatically; its deprecated `usage.include` parameter has no effect. Hosted-funded
routes must use a known model from the reservation price table. Opaque presets and
unknown model IDs are refused because they cannot demonstrate a worst-case bound.
Configured prices cannot lower the table's bound. BYOK uses fixed provider
addresses from the catalog; a key is sent only to its own connection. A fallback
is attempted at most once and only for a documented credits or quota answer.
Generic throttling answers do not trigger fallback: a 429 is eligible only when
the provider's documented response distinguishes exhausted quota (Gemini
`quota_exceeded`, or Groq's zero remaining daily-request header). Ordinary
errors, timeouts, Meta billing setup errors and OpenRouter's
`weight_exceeds_budget` answer do not trigger fallback. Writing roles remain on
models eligible for Writing even when a role override selects the Practice
task. The original speech path remains available; no speech provider is added
by this change.

When both routes of a BYOK task refuse, the answer is `rate_limited` with
`retryAt`, the task and `fallbackConfigured`. `retryAt` is the earliest time
either route could answer again; a route that gave no delay counts as one
minute. Clients treat it as an upper bound: the extension asks again after one
minute (no fallback saved) or three minutes (fallback saved and refused too),
and the server answers from its remembered pause without calling a provider
while both routes still wait. A failed model call also leaves one engine log
line, `[gloss] model failed task=... route=... provider=... status=... code=...
retry_after_s=... suppressed=...`, written at most once a minute per distinct
failure and carrying no text, prompt or key.

### Settings screen routes and the key store

The Mac settings window reads and writes through `/api/ai-settings`: `GET` lists
providers (grouped, with `recommended`, a short phrase and a tooltip) and, per
task, the models of providers whose keys are added with the chosen model and
the backup; `PUT /choice` saves a task's main model and backup in one write;
`PUT /keys/<provider>` tests a key and stores it only when the test passes;
`POST /keys/<provider>/test` tests the stored key again; `DELETE /keys/<provider>`
removes it and its models from the lists; `GET /usage` sums this month's usage
per provider and reports `price unknown` where the counter has no price. The
window reaches these routes only through the app's own command, which forwards
paths under `/api/ai-settings`.

Keys live in `learner_provider_keys`, sealed with AES-256-GCM and bound to the
person and the provider. The secret is `GLOSSY_KEY_SECRET`, or a random file
beside the database that only its owner can read. A key is read back only by
server code, never appears in a response, log or export, and a test call sends
it only to the models list of its own provider's address. A custom
OpenAI-compatible address must be a public https address.

## Usage and cost accounting

`src/server/usage/index.ts` is the pure provider-usage boundary. It maps
OpenAI-compatible, OpenRouter and mock responses; Messages-style responses; and
Gemini `usageMetadata` into disjoint input and output parts. For OpenAI-compatible
responses, cached and cache-write tokens are subsets of `prompt_tokens`, and
reasoning tokens are a subset of `completion_tokens`. Messages-style `input_tokens`,
cache reads and cache writes are separate buckets; thinking tokens split the
inclusive `output_tokens`. Gemini cached content is a subset of `promptTokenCount`,
tool-use prompt tokens are additional input, and thoughts are additional output.
The mock provider uses estimated prompt counts and a fixed completion count.

Prices for per-response estimates live in `src/server/usage/prices.ts`. Each rate
has a unit, source URL, checked date and `known`, `estimated` or `unknown` status.
Rates are integer micro-dollars per million tokens; audio rates are micro-dollars
per second. An undocumented rate is `null` with status `unknown`, never zero. A
computed cost is unknown when a used bucket has no rate. OpenRouter list prices are
estimates because routing can select a different upstream provider. Meta's
published fresh-input, cache-read and output rates are known; its cache-write rate
is unknown and reasoning uses the output rate as an estimate.

Cost is the sum of each disjoint token bucket times its rate, rounded upward once
to a whole micro-dollar. Audio rates include their billing rule. The speech model rounds reported duration down to whole seconds before applying its
50 micro-USD/second rate ($0.18 per hour); the request reservation still rounds
duration up and applies the existing safety margin. Exact decimal conversion is
used for provider-reported USD amounts. If a response
has both a reported and a computed amount, the normalized record keeps both and
uses the reported amount as `costMicros`. It stores signed difference as
`reportedCostMicros - computedCostMicros`; the ratio divides by computed cost, and
`costMismatch` is true only when the absolute ratio is greater than 1% (strictly).
If computed cost is zero, any nonzero reported amount is a mismatch and the ratio
is null.

The budget ledger uses a positive provider-reported cost when available; missing
or zero reports retain the full reservation bound.
The computed amount and mismatch flag stay in the normalized usage record for
comparison. Reservation limits, safety margins and ledger semantics are defined
by `src/server/models/prices.ts` and `src/server/budget/` and are independent of
the per-response estimate table.

Successful proofreading rows also retain OpenRouter's returned serving provider
and the settled cost in micro-dollars. The audit log records provider, model,
latency and settled cost without logging learner text.

Model output is validated against a JSON schema. Learner text is passed as data inside clear delimiters; models have no tools and cannot change the rubric.

For end-to-end tests only, `GLOSSY_MODEL_MOCK=true` replaces the network call in
`sendProviderRequest` with deterministic simulated providers
(`src/server/models/mock-provider.ts`). Routing, reservations, parsing and error
handling still run. It is off by default.

BYOK task preferences choose the provider and model for each task, using only
that learner's saved provider connections. Active-call caps are scoped to the
learner's provider connection. The dispatch table stores a one-way connection
fingerprint; provider keys themselves are sealed in `learner_provider_keys` as
described above. The existing OpenRouter batch
transcription route sends JSON `input_audio` with base64 WAV data; Meta keeps
its existing batch and realtime speech paths. Speech adapters remain limited
to those existing routes. The adapters request providers that deny data
collection; this routing preference is not a claim of independently verified
zero retention. A failed visitor request never falls back to operator-funded
access.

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
routes remain available. BYOK uses the batch path because realtime through
OpenRouter is not supported here.

The stream role, `dictation_stream_asr`, has an audio-time cost bound rather
than a token limit: Meta's realtime handshake exposes no output-token setting.
At the code's $0.003-per-minute rate, the 1.25 safety factor reserves $0.000625
per 10 seconds. The server clamps a requested duration to the remaining daily
`asrSeconds` quota: 300 seconds for guest, local and judge; 180 for pilot; and
1800 for owner. Their maximum daily reservation bounds are $0.01875, $0.01125
and $0.1125 respectively. The transcript cleanup role separately reserves
2048 output tokens.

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

## Proofreading

The model does not return independent fragment edits. For each sentence with a
definite mistake it returns the whole corrected sentence, with every fix applied
together, and a short note per fix. Optional style and expression suggestions
travel separately as `improvements` and are never mixed into the correction.

The server compares each original sentence with its corrected version word by
word (deterministic code in `src/server/proofread/diff.ts`), merges differences
that depend on each other (at most one word between them), and turns each
difference into one `error` suggestion. A note labels a difference by the words it
shares with it. Applying every error suggestion of a sentence, in any order,
gives exactly the corrected sentence, so checking the corrected text again finds
nothing new. A sentence is kept with all of its fixes or none. Improvements are
located as exact fragments of the original and dropped when they overlap an error
fix. A "verify" mode (a server option for re-checking corrected text; no API route
uses it yet) reports errors only: a sentence that comes back unchanged has no
suggestions.

## Two-stage checking in the editor

Stage 0 is the in-browser rule checker with the dictionary spelling rule switched off; it marks grammar and punctuation instantly in Checks. Stage 1 starts when the learner stops typing for about 800 ms. Changed sentence text is sent in batches to `POST /api/detect`, with its SHA-256 hash and the spans Stage 0 already marks. A sentence is identified by the hash of its normalized text, and the answer is cached under that hash, so unchanged sentences are never sent again and sentences that still have pending proofreading suggestions are skipped. Probabilities of at least 0.5 light the AI tab's count indicator. A detected sentence has no proposed edit and adds no underline of its own.

Stage 2 runs when the learner opens AI. Flagged sentences go to the proofreading generator one at a time and the resulting suggestions are placed back at each sentence's position, while other sentences' suggestions stay as they were. There is no per-flag analysis button. The card says "Analyzing…" until the answer arrives. Closing the phone sheet or leaving AI stops the unsent queue. Applying a cloud fix re-checks only the sentence it changed, after every fix, even when another cloud fix is still waiting in that sentence. Leaving the page or switching learner drops the unsent queue, and every detector request is checked against the signed-in learner just before it is sent. When the detector quota is used up or AI is off, automatic scanning stops for the session and the Check with AI button keeps working. Failed detector calls are not repeated for the same sentence.

## Learning in the editor

The suggestion panel is a controlled component with Checks, AI and Learning tabs.
Its host supplies data, callbacks, tab state and the website practice URL; it has
no session, routing or network dependency. It is reused in the phone bottom sheet.
Inline review, Apply, Dismiss, Undo and safe bulk corrections use the same editor
state across tabs. Learning has one website practice link. Saving a newly accepted
expression remains optional and does not navigate away from the editor.

Saved expressions are matched locally with whole-token English inflection rules,
including bounded irregular-verb forms. Independent matches light Learning and
produce short comments without a model call. Accepted replacement spans are
tracked through edits and Undo and excluded from these matches. Samples are
marked as supplied text. The server repeats matching against the authenticated
learner's expressions and excluded ranges before writing `independent_writing`
evidence, once per expression and editor document. This event has no attempt,
verdict or cue, does not change practice scheduling, and stores no draft text.
Accepting a suggestion containing an already-saved expression records assisted
use instead, once for that suggestion's acceptance.

Only opening Learning requests list-aware proposals. A separate fast-tier role
reserves 2048 output tokens and its maximum cost atomically against the detect
quota and normal daily ceiling. Opaque model presets are refused for
this role because they cannot guarantee which model answers. The server selects at
most 30 active saved expressions (currently all saved rows, newest first), and
sends their text and meaning as data alongside the current text. Nothing fitting
is the normal outcome; at most two proposals may specify exact UTF-16 replacement
spans. Code verifies the expression, exact span and the existing meaning guard.
The detector and proofreading prompt never receive the saved list. Opening an
unchanged text reuses the in-memory Learning result, including an empty answer;
editing while a request is pending cannot attach its answer to the wrong text.

## Grammar from the learner's own mistakes

An accepted correction of category `error` is one mistake event. The editor
sends `POST /api/mistakes` for every local and cloud correction the person
applies, with the correction's before and after text, its reason, and the
sentence around the edit (at most 400 characters, with the edit's offset). The
sentence is the person's own text and stays in their own database: it is never
sent to a model, it is cleared from the event after 30 days, and an offset that
does not point at the edit drops the example instead of guessing. Each apply
gets a fresh event id, so replaying a request never counts twice; Undo calls
`DELETE /api/mistakes?suggestionId=` for the events it takes back.

`src/server/grammar/pattern.ts` names the mistake from the edit alone: the
lower-cased changed words with punctuation trimmed (`will call>call`,
`drop:the`, `add:the`, or `case` for capital letters). Edits longer than four
words on either side are rewrites, not rules, and are not tracked. The same
pattern accepted three times in 14 days (`MISTAKE_REPEAT_COUNT`,
`MISTAKE_WINDOW_DAYS` in `src/shared/contracts.ts`) adds a grammar point in
`grammar_points`, and only that request answers with `repeated`, which makes
the editor show one quiet line. "Not for me" (`POST /api/grammar/{id}/hide`)
hides the point; it returns only when the mistake comes back three more times
after that moment. `GET /api/grammar` lists visible points for the Grammar tab
of My words, with the same row as a word and "Correct on your own: n of 2".

Practice offers at most one rewrite task per session
(`GET /api/practice/sessions/{id}/grammar`, one row per learner and session in
`grammar_rewrite_tasks`), after the second exercise or at the end of a short
round. A point is not offered again within 12 hours, and an Active point only
as a refresher after 14 days. The task shows the person's own sentence with the
wrong part marked and an answer field; `POST /api/practice/grammar/{id}/answer`
is checked by code: the answer must contain the corrected wording and no longer
the wrong wording, and the rest of the sentence may be reworded. A right answer
on a new UTC day counts once toward Active (two needed); a wrong answer changes
nothing, and a skip (`.../skip`) is stored as a skip. No model call is made.

`GET /api/words/edge` backs the quiet "Try today" line under the writing field.
It is today's stored list of the word engine (at most three words, the same for
the whole UTC day) without words that are already active, each with its own-use
progress. The browser ticks a word when the person's own text contains it,
matching locally; text is not sent anywhere for this.

The voice answer is a microphone in the corner of the answer field of
output tasks. Pressing it starts live dictation through the stream routes
(`features/speech/live-stream.ts`): 16 kHz audio frames go to
`/api/speech/stream` and partial text is written into the field while the
person speaks; the next press ends it and the final text replaces the partial
text. When the server answers `batch_transcription_required` (live dictation
is not offered with the person's own key), the field records first and sends
the recording to the same speech-to-text route as before when it stops. The
text is then fixed and checked like any typed answer. There is no separate
confirm step.

## Starter set and frequency bands

The app ships a curated starter set of 660 English entries: single words
and common expressions, each with a frequency band, a CEFR level (A2 to C1), a
definition of at most 12 words, one example sentence, up to three light topic
tags and hint data: a short structure note, three common phrases and an
American IPA pronunciation (an origin note only where it is well established).
Levels: A2 105, B1 125, B2 170, C1 260. There is no separate C2 level; the
"Proficient or native" choice uses the C1 entries. The entries live in
`src/server/learning/starter/` as original hand-written data in batches of at
most 100. They are not taken from any published vocabulary list, and the
definitions, examples and hint data are our own wording. Translations are not
part of the starter data.

`loadStarterSet` (`src/server/learning/starter/schema.ts`) validates the set when
it is first used: required fields, accepted bands, levels and tags, printable
ASCII (the pronunciation field may hold IPA letters), a definition of 2 to 12
words that does not contain the entry or a form of it, an example sentence that
contains the entry (base or inflected form), a structure note that does not
contain the entry, three distinct phrases that each contain the entry in base
form, American IPA between slashes, at most one entry per expression, no two
entries with the same stem, and no duplicated or copied-looking definition or
example. A broken edit fails the tests and the first request rather than
reaching a learner. `npx tsx scripts/check-starter-set.ts` prints the counts and
fails on any of these rules.

**Word check order and mix.** A round has up to 24 entries. `WORD_CHECK_MIX`
(`priority/settings.ts`) gives the level mix: A2 takes 16 A2 and 8 B1; B1 takes
4 A2, 12 B1 and 8 B2; B2 takes 6 B1, 12 B2 and 6 C1; C1 takes 6 B2 and 18 C1.
The round can be shorter when the remaining set cannot fill that mix. Within a
level the entries are ordered by frequency band, then rotated across first-tag
and word-or-expression queues; seeded hashes break ties. A persisted round is
reused during the UTC day.

**Frequency source and licence.** The candidates below were considered before
selecting Google Books Ngram exports for the embedded frequency table:

| Candidate | Licence of the data | Result |
| --- | --- | --- |
| wordfreq (rspeer) | Code Apache-2.0, data CC BY-SA 4.0; data frozen since 2021 | Share-alike; would need a separate CC BY-SA data file |
| hermitdave/FrequencyWords | CC BY-SA 4.0 | Share-alike |
| SUBTLEX-US (Brysbaert & New) | CC BY-NC-SA 4.0 on the author's OSF page | Non-commercial and share-alike |
| google-10000-english | Not an open licence; LDC terms, commercial use discouraged | Not clean |
| Google Books Ngram exports | CC BY 3.0 | Used: an embedded band table built by `scripts/build-frequency-bands.ts` |
| Linguabase | CC0 1.0 | Clean, but ranks familiarity, not corpus frequency |

The derived Google Books word-to-band table retains CC BY 3.0 attribution in
the generated file and in `THIRD_PARTY_NOTICES.md`. The raw exports are not
redistributed. Linguabase measures familiarity rather than corpus frequency.

**How a band is assigned (curated).** Each entry is placed by hand into one
band, using the following definition, applied in order:

- `core` - function-like words and phrases met dozens of times a day in any
  writing, including beginner material ("on time", "right now", "decide").
- `common` - everyday vocabulary that a B1 learner meets most days, in general
  or workplace writing ("suggest", "temporary", "make a decision").
- `uncommon` - vocabulary that a B2 learner meets regularly but not daily, and
  mostly in one register ("negotiate", "reluctant", "keep track of").
- `rare` - lower-frequency but realistic words and idioms that a C1 learner
  meets in careful writing or speech ("meticulous", "inevitable", "cut corners").

Because the bands are curated, they are an editorial approximation of frequency,
not a measured Zipf value. They are consistent within the starter set and are
used only to order and explain words, never shown to the learner as a score.
The generated Ngram table now supplies measured bands for added words (see
below); the curated starter bands still win wherever they exist.

**Measured bands for added words (generated).** `src/server/learning/priority/frequency-bands-data.ts`
holds 159,812 single words with one band each, built from the Google Books
Ngram English 1-grams (version 20200217, export parts 15..23 of 24: the
globally ordered shards that hold every untagged all-lower-case ASCII
spelling). `scripts/build-frequency-bands.ts` streams the exports outside the
repository, sums every spelling across all export years, and picks the three
band boundaries that best match the curated starter bands (minimum counts:
core 112677502, common 35306310, uncommon 1608134). `estimateBand` consults
this table first: a single word takes its table band, a phrase takes the
rarest band of its component words, and anything missing falls back to the
provisional rule below. In-sample agreement with the curated starter set is
183 of 400 (45.75%): curated bands stay editorial and pedagogical, while the
table is raw corpus frequency. The table is deterministic for the corpus version, capped
near 1.5 MB, and carries its source URLs, SHA-256 checksums and own hash in
its metadata.

**Fallback for words missing from the table.** `estimateBandFromRule` in
`src/server/learning/priority/intake.ts` preserves the previous estimate for a
word absent from the corpus table, or a phrase with a missing component. It
uses no corpus or network call. A curated band always wins, then a complete
corpus lookup, then this coarse fallback. Bands are never shown as a score.

The rule is a single pass with no ambiguity. Define the input as the normalized
text (lower case, trimmed, inner whitespace collapsed to one space), an optional
set of tags drawn from the starter tag set (`work`, `time`, `people`,
`communication`, `money`, `travel`, `study`, `technology`, `daily`, `emotion`),
and the length `n` = number of ASCII letters in the normalized text. An input
with no tags is estimated as if it had the empty tag set. Apply exactly one of
the following cases, in this order, and stop at the first that matches:

1. The normalized text equals one item of the enumerated single-word list below
   (27 items, ASCII, lower case, compared after normalization). Result: `core`.
2. The normalized text equals one item of the enumerated expression list below
   (20 items, compared after normalization, so inner spacing does not matter).
   Result: `core`.
3. The normalized text contains at least one space. Result: `common` when the
   tag set contains `daily` or `time`, otherwise `uncommon`.
4. Otherwise (a single word, including unknown `ok`/`hi`-style short forms): base
   score 2, plus 1 if the tag set contains `daily` or `time`, plus 1 if
   `n <= 7`. Result by total score: 4 or more -> `core`; 3 -> `common`; 2 ->
   `uncommon`; 1 or less is impossible for this branch.

The enumerated lists (these are the exact, full lists; nothing outside them
counts as a list hit):

- single words: `a`, `an`, `and`, `are`, `at`, `be`, `but`, `by`, `can`, `do`,
  `for`, `get`, `go`, `have`, `he`, `here`, `how`, `i`, `in`, `is`, `it`,
  `look`, `make`, `me`, `my`, `no`, `not`.
- expressions: `a lot`, `again`, `at home`, `best wishes`, `a bit`, `all right`,
  `excuse me`, `good morning`, `good night`, `how are you`, `i think`, `in the
  end`, `never mind`, `of course`, `on time`, `right now`, `see you`, `thank
  you`, `the same`, `what about`.

Worked examples: `back` with no tags -> case 4, `n` = 4, score 3 -> `common`.
`ok` with no tags -> case 4, `n` = 2, score 3 -> `common`. `time` with the
`time` tag -> case 4, `n` = 4, score 4 -> `core`. `deadline` with no tags ->
case 4, `n` = 8, score 2 -> `uncommon`. `on time` -> case 2 -> `core`. `talk it
over` with the `daily` tag -> case 3 -> `common`. `talk it over` with no tags ->
case 3 -> `uncommon`. Tags do not affect cases 1-3, and case 4 never returns
`rare`.

This fallback separates short words from long words with few daily tags. It
does not override a curated or corpus band, and keeps the stored band vocabulary.

## Word engine: statuses, priority and the session

`src/server/learning/priority/` chooses the next words and updates them after
answers. `rules.ts` owns state and rung transitions, `scheduler.ts` owns
ordering and session slots, and `engine.ts` reads and writes learner-owned rows.

A word is a saved expression, a starter entry or a Word check word. Its status
is Learning, Ready to activate, Active or Hidden. Active requires two
independent uses on different UTC days at least three days apart. The shared
journal reads `independent_writing` and `independent_speaking`; practice answers
and self-reports do not count as own use. Repeated reports for one document are
idempotent, and matching text under a saved-expression id and a starter id is
one word. Two consecutive errors step the status down. Reactions can move a
word to Ready, hide it, or step its rung down. Hinted answers can change the
practice status but do not earn productive credit or independent-use evidence.

**Words of the day.** `GET /api/words/today` returns three words for the current
UTC day, the engine's reason for each choice, and whether each word has been
used today. The selected IDs and reasons are persisted once per learner and
day, including an empty selection, so repeat requests do not reshuffle that
day's list. Choice settings live together in
`src/server/learning/priority/settings.ts`; defaults prioritize saved words,
then Word Check words, then starter words, while frequency, familiarity,
personal relevance, recent use and progress affect ordering or eligibility.
These values are implementation defaults, not learner-facing or owner-approved
weights. Own-use evidence is written to `word_use_events` with only learner,
word, document and event metadata. The extension detects unassisted typed input
locally and sends IDs only; pasted text and text inserted by a gloss suggestion
are excluded. The field contents are never sent to the words-of-the-day route.

**Word Check choice.** A round of up to 24 entries uses the learner's current
level estimate, or the selected starting level before any answers exist. Within
each level it orders by frequency band, then rotates internal queues based on
the entry's first tag and whether it is a word or phrase; seeded hashes break
ties. Selected interests are not stored or read by this selector. Previously
answered entries and words the learner already keeps are excluded. Word Check
self-reports set the starting state: `use` creates no practice word,
`know_unused` starts Ready, and `not_sure` or `new` starts Learning. A `new`
answer uses a daily introduction place only when first selected for a session.

**First and later sessions.** Starter entries use curated frequency bands;
other words use the generated frequency table, then the documented estimate
for misses. Saved expressions matching a starter entry keep the starter band.
User-saved words are marked personally relevant and, while
`USER_SAVED_WORDS_FIRST` is true, are ordered before the general pool; their
unserved age is tracked separately, with the `FIRST_SAVED_WAIT_DAYS` target
that applies when the queue and daily limits permit it. Within the saved and
general groups, the scheduler orders by frequency, due or saved time, repeated
errors, Word Check uncertainty, then a `Too easy` reaction. The session first
offers Ready words, then Learning words, then due Active refreshers, within the
3 activate / 3 learn / 2 keep slot shape. The selector also enforces due times,
two shows per day and three consecutive sessions at most. It starts up to three
brand-new words per day, reducing that to one when six reviews are due or
recent accuracy is below half after four answers.

Familiarity is intake evidence rather than a continuously updated rank. A
Word Check or saved-expression `known_unused` self-report starts Ready;
`new` and `used` saves start Learning until independent evidence satisfies the
activation rule. Later practice progress changes due dates, errors, rung and
status. `productiveAnswers` affects rung progression but is not a direct
tie-break in the selector; the exported `priorityScore` is a compatibility
calculation and does not choose session words.

The server returns one short reason with each offered word, written as one
short English sentence (`PRIORITY_REASON_STYLE`). It combines the frequency
band, saved or Word Check facts, and current progress. Two screens show it
behind a question-mark sign: the practice answer card and every row of My
words, placed right after the word, so it is visible without opening the row.
Hover, focus and tap open the same bubble in both places
(`src/components/word-reason.tsx`). My words also shows a plain frequency label
(shown only for uncommon and rare words) derived from the stored band, and moves
a word by hand (`POST /api/words/{id}`: mark as known, hide, move back to
learning, always keeping the rung the word has); the move is written to the
journal as a full word state, and an active word is never moved by hand. The
server keeps the state before the last move for ten minutes in `word_move_undo`,
and `POST /api/words/{id}/undo` restores it exactly (status, rung, error streak,
next review); the request carries no state, so it cannot set an arbitrary rung. Every submitted practice answer is journaled with task kind, hint use and
result. If output evaluation is unavailable, an unscored journal row records
the attempt without changing progress or schedule; unavailable rows are excluded
from evaluated-answer streaks, accuracy, task adaptation and word replenishment.
Legacy answered session items without a journal row are also excluded when their
stored output evaluation or answer verdict says `unavailable`.

`db/migrations/0010_word_engine.sql` stores per-learner word state
(`word_progress`) and answers (`word_practice_events`). Statuses, bands and the
rung are integers or short strings with CHECK constraints; every row carries
`learner_id` and a foreign key on the learner.
`db/migrations/0011_word_real_use.sql` adds `real_use_documents`,
`real_use_days`, `real_use_last_at` and `word_check_answer` to `word_progress`;
the first two mirror distinct evidence documents and days, the last keeps the
Word check answer that decides whether a word is brand new.
`db/migrations/0012_onboarding_level.sql` adds `learners.level`, the Word check
level estimate, plus `word_progress.level` (the starter level a word was served
at) and the `word_check_entries` table of rounds described below.

Practice sessions use the same engine through `src/server/practice/word-source.ts`.
There is one status and schedule per word, in `word_progress`; the compatibility
table in `0013_practice_word_progress.sql` is unused by the application.
`0014_practice_exercise_pool.sql` and `0015_practice_sessions.sql` reference the
engine's learner-owned word identities, so starter and Word check words do not
need synthetic saved expressions. Their definitions and pronunciation come
from the curated set when present; missing pronunciation data is omitted from
the interface. Engine word IDs stay stable when a saved expression with the
same normalized text arrives.

`0020_speech_evidence.sql` adds the independent speech kind while preserving
existing evidence and separate per-kind document uniqueness. My words reads
the same journal and replays the same spacing rule without changing status or
scheduling. Its progress is capped at the two required uses; scored practice
and assisted use contribute nothing. A word demoted by practice may still show
two accepted historical uses while its stage is Ready.

Session creation checks its request ID before selecting words, in the same
transaction that reserves the day's new-word places. Answers update the engine
and the session item atomically. A later reaction annotates that answer event
without adding another answer or productive credit. The current exercise pool
serves rungs 1-4; words at engine rungs 5-6 receive rung-4 recall, and the event
records the exercise actually served.

## Learning event journal and file transfer

`db/migrations/0027_learning_event_journal.sql` gives each installation a
random 128-bit device ID in `settings` and assigns it a monotonically increasing
sequence. A journal event is identified by `device_id:device_seq`; the unique
constraint is the device and sequence pair. Events are replayed by UTC event
time, device ID, then device sequence so imports can arrive in any order. The
migration backfills existing event sources in a stable order and records a
replayable state seed for each existing progress row. `learning_word_identity`
keeps each learner's word ID, display text and normalized key outside the
transferable journal so a removed `word_progress` cache row can be restored,
including for starter words without a saved expression.

SQL triggers journal own-use evidence, practice answers and reactions, hidden
words, saved-word add/edit metadata, daily words and familiarity changes. A
reaction records whether it was part of the answer or added later, preserving
the original practice transition during replay. Level selection, Word Check
answers, real-use checkpoints and first scheduler introductions are recorded
in their application transactions. Event payloads contain IDs and learning
metadata only: they do not contain word text, example sentences, dictated or
typed text, or provider keys.

`src/server/learning/events.ts` validates event envelopes and payloads, reduces
replayable events with the existing `rules.ts` transitions, and rebuilds
`word_progress` as a cache, inserting missing rows from the journal and local
word identity table without adding another seed event. Imports merge by event
ID, reject conflicting duplicates, advance the local sequence if an imported
event belongs to this device, then rebuild progress when new events were added.
`src/server/learning/journal.ts` combines local source rows with imported
own-use and practice-answer events that have no local projection, so ordinary
engine reads keep their activation counts and success streaks. The authenticated
`GET /api/learning/journal` route downloads JSON; `POST` accepts at most 8 MiB.
Exports and local CLI file reads/writes use the same 8 MiB bound, and journals
are limited to 50,000 events. `npm run learning:journal -- export|import
--learner <id> --file <path>` provides the local developer command. This is file
transfer only; there is no automatic sync or export screen.

The 30-session priority simulation compares the rebuilt progress fields with
`word_progress`; the journal reducer also has order, duplicate and interleaved
device coverage. `word_progress` remains the runtime state cache in this wave.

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
(default `B1`). It uses the mix listed above. Previously answered words and
words the learner already keeps are skipped. Within each level, frequency bands
come first; first-tag and word-or-expression queues rotate, with seeded hashes
breaking ties. The served round is persisted and reused for the UTC day. If the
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
learner has answered, rounded down and clamped to A2-C1; with no answers it is
B1. It is cumulative, so a later round refines an earlier estimate without a
separate history. The rule is deliberately coarse: it separates adjacent
levels and nothing more. It never flatters a learner (a mean of 1.9 is B1) and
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
names where checks are disabled, and personal spelling words in local browser
storage. It stores no provider credentials or page text. These settings and
dictionary words are not included in server request bodies; the configured
origin selects the server, while eligible text and ranges follow the flows
described above.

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
Dismissals have no age or count limit. Open clients hiding or showing fixes
share a revision and read only changed keys to synchronize their display.
These operations require neither model calls nor budget reservations.

The database holds keyed identifiers and AES-GCM ciphertext. Each row's
encryption key also depends on the input sentence. The separate cache key is
created beside the database. A person who obtains both files can test a guess
at an exact sentence and read its cached result. Losing the cache key makes
the rows unusable, and startup removes them.

Readable proofreading fragments and request replay data expire after 24
hours. A running server sweeps at startup, on writes and every 15 minutes.
The server keeps usage counts and deliberately saved practice expressions.
**Forget my texts** clears the learner's writing fragments, full answers
(including derived answers), checked marks and dismissals, and advances an
epoch. Earlier requests cannot dispatch, return cached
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
