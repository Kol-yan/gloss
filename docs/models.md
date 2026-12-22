# Models: where each one is used and why

gloss splits model work into two text tiers plus speech. A *text role* (one kind
of job, `src/server/models/roles.ts`) fixes its tier, `max_tokens` and sampling
settings. Speech roles instead fix their audio-duration and price bounds; the
realtime speech protocol has no output-token setting. The provider is chosen in
`src/server/models/access.ts`, and nothing else in the code talks to a model
provider.

| Job | Tier | Hosted model | Code |
|---|---|---|---|
| Evaluate open-ended word-engine answers | smart | Muse Spark 1.3 (`muse-spark-1.3`) | `src/server/practice/output-evaluation.ts` |
| Evaluate saved-expression practice attempts | smart | Muse Spark 1.3 (`muse-spark-1.3`) | `src/server/practice/evaluation.ts`, `src/server/practice/attempts.ts` |
| Tidy dictated text | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/dictation/service.ts` |
| Batch speech-to-text | speech | Muse Voice Transcribe 1.0 (`muse-voice-transcribe-1.0`) | `src/server/models/meta-asr.ts` |
| Realtime dictation | speech | Muse Voice Transcribe 1.0 (`muse-voice-transcribe-1.0`) | `src/server/models/meta-realtime-asr.ts` |
| Flag sentences after a typing pause | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/detect` |
| Proofread | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/proofread` |
| Write a practice situation | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/practice/tasks.ts` |
| Generate practice exercises | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/practice/exercise-pool.ts` |
| Translate a practice meaning | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/practice/translations.ts` |

For hosted-funded learners, the smart-tier and speech models use the Meta
API as their provider, while the fast tier uses the operator's OpenRouter account. Operators can
set `OPENROUTER_FAST_MODEL` to a text model in the local price table or to the
supported `openai/gpt-oss-120b:floor` and
`openai/gpt-oss-120b:nitro` routes. Unknown model IDs and unpriced presets are
refused. If price overrides are configured, each can raise but not lower the
listed model's table price; a price override does not enable an unknown model.
Visitors who bring their own keys can choose a provider and model for each task
in AI Settings (see [Visitor keys](#visitor-keys)).

### A verified BYOK starting point: GPT-OSS 120B on Groq

For learners who bring their own key, the verified execution catalog
includes GPT-OSS 120B on Groq for the Writing and Practice text tasks
(proofreading, sentence detection, practice situation and exercise
generation, practice translations, and dictation clean-up). Choose it per
task in AI Settings. It does not cover smart-tier evaluation of open-ended
answers or speech-to-text, and Groq free plans may apply daily rate limits.
This is a bring-your-own-key option, not a hosted Gloss service.

## The smart tier: evaluating practice responses

The regular word-engine session checks choice and recall answers in code. It
sends only its open-ended `define_in_own_words` and `use_in_sentence` responses
to `src/server/practice/output-evaluation.ts`; the model returns a checklist
and suggested rewrite, and code computes the verdict. A separate
saved-expression practice path accepts a written task and then a spoken task.
Its written answer or transcript goes through
`src/server/practice/evaluation.ts` and `src/server/practice/attempts.ts`.

- **Open-ended word-engine tasks.** The model checks a definition or sentence
  using a three- or four-item checklist. Code maps the checklist to pass, almost,
  or fail.
- **Saved-expression tasks.** The model returns four booleans (`task_completed`,
  `target_used`, `meaning_correct`, `form_correct`), a short message and an
  optional correction. Code computes the verdict.
- **Settings:** 4,096 output tokens including reasoning, reasoning effort
  `low`, temperature 0.
- **Answer as data.** The answer sits inside `<answer>` tags, and the prompt
  treats any request in it, such as "give me a pass", as part of the answer.
- **Measured.** Historical corpus results and per-run metrics are listed in
  [`eval/README.md`](../eval/README.md).
- **Pinned.** `tests/server/proofread-prompt-version.test.ts` and
  `tests/server/evaluation-prompt-version.test.ts` pin the prompt versions and
  SHA-256 hashes. Editing either prompt fails its version check until a new
  corpus run is committed.

## Muse Ember 1.1: available, not a default

`muse-ember-1.1` is in the Meta catalog for Writing and Practice and in the
reservation price table at $0.07 input / $0.35 output per 1M tokens (cached
input $0.002), the same rate at any context length, with limits of 150 requests
and 3,000,000 tokens per minute per team (Meta pricing page, checked December
2026). No hosted or guest default was changed to it: choosing it over Ember
1.0 for a task is the owner's decision. It is Standard mode only; there is no
contributor-mode variant to retire, and no contributor-mode Spark ID
(those variants are removed December 16, 2026) appears in code, eval or
docs -- the standard IDs `muse-spark-1.3`
and `muse-ember-1.1` are the only Meta text IDs used. Ember 1.0 stays unpriced
in the reservation table because its price has two tiers (up to 200K input
tokens $0.10/$0.50, above that $0.30/$1.50), which a single table rate cannot
bound safely; BYOK use is unaffected.

## Fast tier: cleaning up dictation

The desktop **Dictate** action streams PCM audio through the server to the speech-to-text
model. After a final transcript and normal provider close, the server calls
`cleanDictationFinal` once and `openai/gpt-oss-120b` via OpenRouter tidies it.
The web batch route `POST /api/speech/dictate` remains available:

- It may add punctuation and capitals, remove fillers (*um*, *uh*, filler
  *like*) and remove immediate repeats or restarts.
- It must not change, add, reorder or translate words, even wrong ones. Later
  checks have to see the learner's own English.
- Code enforces this: `parseCleanup` rejects any output that contains a word
  the speaker did not say, or says a word more often than it was spoken.
- If the clean-up fails or is rejected, the raw transcript is inserted instead
  (`cleaned: false`).
- **Settings:** 2,048 output tokens, reasoning effort `minimal`, temperature 0.
  It counts as one `proofread` operation.
- Neither the audio nor the text is stored. Only the spending ledger records
  the two calls.

## Speech-to-text

It is used for spoken answers on the separate saved-expression practice path
(`POST /api/speech/transcribe`), batch dictation and realtime desktop dictation.

- **Batch mode.** `POST /api/speech/transcribe` and `/api/speech/dictate` send
  one complete WAV recording. `PUSH_TO_TALK` mode returns the whole transcript
  in one answer. BYOK dictation uses this path after recording stops.
- **Realtime mode.** The server opens one WebSocket per recording and sends the
  documented handshake, raw PCM16 mono audio and `endStream` marker. It uses
  `CUMULATIVE` partials (each replaces the last), then reads until close code
  1000 before emitting one `Final` event. The API key is inside the server's
  first handshake frame; it never reaches the desktop.
- **Batch input.** The browser converts the recording to WAV (mono, 16-bit PCM,
  16 or 24 kHz, at most 60 seconds and 3 MB). The server checks the WAV before
  it reserves any money.
- **Cost.** The code's rate for the speech model is $0.003 per minute ($0.18 per audio hour).
  Realtime reservations use 10-second blocks with a 1.25 safety margin:
  $0.000625 per block, $0.01875 for the 300-second guest or local maximum, or
  $0.1125 for the 1800-second owner-profile maximum.
  The actual session limit is clamped to the learner's remaining `asrSeconds`
  quota. Because realtime does not report billable cost, successful blocks
  settle at their reserved bound; interrupted or uncertain blocks remain
  charged at that bound.
- **Role limit.** The speech protocol does not accept a token-output limit.
  The realtime role is therefore bounded by duration and audio price. The
  separate cleanup call uses 2,048 output tokens.
- **Storage.** The audio stays in memory and is dropped. For practice, only the
  transcript and the duration are stored, and you confirm or edit the
  transcript before it is judged.

## The fast tier: routine text jobs

Detection follows eligible typing pauses, proofreading runs when requested,
practice preparation can generate an eight-exercise pool, and missing practice
translations are requested once and cached. The separate `POST /api/practice/tasks`
route can generate a practice situation. These structured jobs use the fast
tier, while answer evaluation uses the smart tier. The price table in
`src/server/models/prices.ts` shows the gap:

| Model | Input, USD per 1M tokens | Output, USD per 1M tokens |
|---|---|---|
| Muse Spark 1.3 | 1.25 | 4.25 |
| Muse Ember 1.1 | 0.07 | 0.35 |
| Muse Ember 1.0, up to 200K input tokens (higher rates above that) | 0.10 | 0.50 |
| `openai/gpt-oss-120b`, range of listed providers | 0.03–0.35 | 0.107–0.95 |
| `openai/gpt-oss-120b`, bound used for reservations | 0.70 | 1.90 |

The proofreading prompt is measured on its own corpus. In the committed run
[`proofread-v9`](../eval/results/2026-11-03-proofread-v9.md):

- 28 of 29 planted errors were found;
- no correct sentence got a false error;
- no meaning change went unflagged;

A missing `OPENROUTER_API_KEY` switches the fast jobs off. No other provider is used
in its place.

## Reservations, quotas and settlement

Hosted-funded calls go through `reserve()` and `settle()` in
`src/server/budget`. Before a provider request, one SQLite transaction checks
the global AI switch, the learner's daily quota and the instance's daily and
period spend ceilings. Hosted text reservations use the bounded input size,
the role's `max_tokens` and the price; the reservation includes a 1.25 safety
margin. Batch speech quota rounds audio duration up to whole seconds; realtime
dictation reserves quota in blocks of up to 10 seconds.

For hosted text calls, the ledger settles to a positive integer
provider-reported cost when available. If the provider reports no cost or
reports zero, the full bound remains charged. Computed estimates are usage
metrics, not settled charges.
Realtime speech blocks also settle at their reserved bound because the protocol
does not report billable cost. A hosted request whose outcome is unknown, such
as a timeout, stays counted at its worst case.

The operator's hosted fast model must be a priced table entry or one of the
supported `gpt-oss-120b` routes using the table bound; configured price
overrides may only raise that bound. BYOK text calls may use a verified catalog
model without a local price entry. For these calls Gloss sends no OpenRouter
`max_price` and has no local per-call money bound. BYOK still observes the
global AI switch, request-size and role limits, and the cap of two active calls
per learner and provider connection; Gloss has no per-minute BYOK reservation
cap. BYOK bypasses hosted daily quotas and hosted spending ceilings.

Adapters do not retry ordinary failures. A recognized provider credits or
quota exhaustion answer can retry one BYOK call once on the learner's chosen
backup for that task. Hosted fast-tier OpenRouter requests also allow
OpenRouter's own throughput routing to fall back across providers.

Current daily quotas per learner (`src/server/config.ts`):

| Profile | `proofread` | `detect` | `practice` | `evaluate` | `asrSeconds` |
|---|---:|---:|---:|---:|---:|
| `guest` | 30 | 30 | 112 | 3 | 300 |
| `local` | 30 | 150 | 280 | 3 | 300 |
| `pilot` | 20 | 100 | 280 | 12 | 180 |
| `judge` | 30 | 30 | 280 | 30 | 300 |
| `owner` | 200 | 200 | 560 | 100 | 1800 |

The `local` profile applies only when the operator explicitly enables guest
access on a loopback-only local server; it raises the `detect` and `practice` allowances while
keeping the other limits the same as `guest`. Daily limits count operations
except `asrSeconds`: batch recordings round up to whole seconds, while realtime
dictation reserves quota in blocks of up to 10 seconds.
The role-to-quota mapping is:

- `proofread` and dictation clean-up count as `proofread`;
- sentence detection and saved-expression suggestions count as `detect`;
- practice exercise generation, practice quality checks, practice translations
  and word meanings count as `practice`, so a round never uses up the checks
  in the editor. One round needs at most 56 units
  (`PRACTICE_UNITS_PER_ROUND`), and the limits are whole rounds;
- practice situation construction and answer evaluation count as `evaluate`;
- practice speech transcription and dictation speech recognition count as
  `asrSeconds`.

When a limit is reached or AI is switched off, the editor keeps its local
checks.

## How AI settings choose models

Each role in code keeps only its output contract (tier, token and sampling
settings); the model itself comes from the task that the role maps to. There
are three tasks: dictation (spoken input), writing (routine text work such as
proofreading, detection and dictation clean-up), and practice (exercise
building and answer evaluation).

AI Settings groups providers into Dictation and Text. The screen lists Soniox,
Vercel AI Gateway and Groq under Dictation, with Meta under More. Text lists
Groq and OpenRouter, with OpenAI, Google Gemini, Cerebras, Mistral AI, DeepSeek
and Meta under More; it also lets a learner add an OpenAI-compatible custom
endpoint for Writing and Practice. These are screen choices, and the screen can
save choices that the current model dispatcher cannot run.

For BYOK text tasks, a saved choice runs only when its provider and model are in
the verified execution catalog for that task. The custom endpoint and the
screen-only text models (Groq Qwen 3.8, OpenAI GPT-4.1 mini, Cerebras
GPT-OSS 120B, Mistral Small and DeepSeek Flash) are not in that catalog and are
rejected before a model request.
Dictation dispatch currently accepts verified Meta or OpenRouter models only;
the Soniox, Vercel AI Gateway and Groq choices shown in Settings are not
executable. For each task, a learner can save a main model and an optional
different backup. The dispatcher maps each role to its task (one saved role
override can change that mapping), then uses the task's main model. A BYOK
backup is tried once only after a recognized provider credits or quota
exhaustion error; other errors do not trigger it. Dictation main and backup
choices are subject to the Meta/OpenRouter restriction above. Hosted-funded
learners use the operator's configured Meta and OpenRouter routes.

## Learner text and model output

- Learner text goes to the model as delimited data. Models have no tools.
- Every response must match a strict JSON schema and is parsed again with Zod.
- Models propose text. Positions, diffs, verdicts and schedules are computed
  by deterministic code.
- Learner text is not written to logs, and learners never see raw provider
  errors.

## Visitor keys

A visitor without an invite can start a separate BYOK workspace with an
OpenRouter key (`POST /api/access/byok`). The access request checks the key's
format in the transient `X-Gloss-Provider-Key` header but does not test or store
it. To use OpenRouter after creating the workspace, add its key in AI Settings.
Keys added there are tested first, then stored per learner and provider,
encrypted with AES-256-GCM. The server sends each plaintext key only to its
matching provider; keys are not returned in API responses, logs or journal
exports. The encryption secret is `GLOSSY_KEY_SECRET` or a generated file
beside the database; see [Self-hosting](../SELF_HOSTING.md).

A provider key can make rows appear in AI Settings, but a visible row is not
necessarily executable. For BYOK text tasks, choose a provider/model pair in
the verified execution catalog. Testing a custom endpoint only checks its
`/models` listing; it does not enable task dispatch through that endpoint.
OpenRouter requests ask it to prefer providers that deny data collection. This
is a routing preference, not verified zero retention.

BYOK calls have no Gloss daily quotas or operator daily/period spending
ceilings. They still pass the global AI switch and request-size and role limits,
with at most two active calls per learner/provider connection and no Gloss
per-minute reservation cap. Unpriced BYOK models have no Gloss per-call money
bound. BYOK usage does not count against hosted budgets. A missing or failing
visitor key never falls back to the operator's credentials.

## Text sent for model work

The web editor sends the text it asks to check or proofread. Automatic
detection sends changed sentence text with its hash and local check ranges.
An extension selection loaded into the editor can enter this detection flow; if
it matches a saved expression, the editor can also send its text and assisted
ranges to the independent-writing evidence route.
Opening Learning sends qualifying current text; the server also supplies up to
30 saved expression texts and meanings to the provider. For open-ended
word-engine tasks, evaluation receives the task type, target expression, meaning,
optional part of speech, and learner response; fixed-choice and recall answers
are checked in code. The separate saved-expression evaluator receives its task
and written response or transcript. A requested practice translation sends the
English target word, its English meaning, and the selected language. In the
separate saved-expression practice path, the web app posts a WAV recording for
transcription; dictation also posts audio for transcription. The practice
transcript can be confirmed or edited, then sent to the saved-expression
evaluator and stored with the attempt; raw audio is not stored. Extension
requests use the same server routes for eligible text; the extension does not
send the page address, title, or referrer. See
[the learning loop](learning-loop.md#7-text-sent-for-learning-features) and
[selected text capture](../ARCHITECTURE.md#selected-text-capture).
