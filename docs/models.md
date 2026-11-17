# Models: where each one is used and why

gloss splits model work into two text tiers plus speech. A *text role* (one kind
of job, `src/server/models/roles.ts`) fixes its tier, `max_tokens` and sampling
settings. Speech roles instead fix their audio-duration and price bounds; Meta's
realtime protocol has no output-token setting. The provider is chosen in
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

For hosted-funded learners, Muse Spark and Muse Voice Transcribe use the Meta
API, while the fast tier uses the operator's OpenRouter account. Operators can
set `OPENROUTER_FAST_MODEL` to a text model in the local price table or to the
supported `openai/gpt-oss-120b:floor` and
`openai/gpt-oss-120b:nitro` routes. Unknown model IDs and unpriced presets are
refused. If price overrides are configured, each can raise but not lower the
listed model's table price; a price override does not enable an unknown model.
Visitors who bring their own key use OpenRouter for everything (see
[Visitor keys](#visitor-keys)).

## Muse Spark 1.3: evaluating practice responses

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

## Fast tier: cleaning up dictation

The desktop **Dictate** action streams PCM audio through the server to Muse Voice
Transcribe. After a final transcript and normal provider close, the server calls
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

## Muse Voice Transcribe 1.0: speech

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
- **Input.** The browser converts the recording to WAV (mono, 16-bit PCM,
  16 or 24 kHz, at most 60 seconds and 3 MB). The server checks the WAV before
  it reserves any money.
- **Cost.** Meta charges $0.18 per audio hour. Realtime reservations use 10
  seconds per block at 1.25 safety margin: $0.000625 per block, $0.01875 for
  the guest 300-second maximum, or $0.1125 for the hosted 1800-second maximum.
  The actual session limit is clamped to the learner's remaining `asrSeconds`
  quota. Because realtime does not report billable cost, successful blocks
  settle at their reserved bound; interrupted or uncertain blocks remain
  charged at that bound.
- **Role limit.** The Meta ASR protocol does not accept a token-output limit.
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
tier, while answer evaluation uses Muse Spark. The price table in
`src/server/models/prices.ts` shows the gap:

| Model | Input, USD per 1M tokens | Output, USD per 1M tokens |
|---|---|---|
| Muse Spark 1.3 | 1.25 | 4.25 |
| `openai/gpt-oss-120b`, range of listed providers | 0.03–0.35 | 0.107–0.95 |
| `openai/gpt-oss-120b`, bound used for reservations | 0.70 | 1.90 |

The proofreading prompt is measured on its own corpus. In the committed run
[`proofread-v9`](../eval/results/2026-11-03-proofread-v9.md):

- 28 of 29 planted errors were found;
- no correct sentence got a false error;
- no meaning change went unflagged;
- 40 calls cost $0.0035.

A missing `OPENROUTER_API_KEY` switches the fast jobs off. Meta is never used
in its place.

## Every call is paid for in advance

Model calls go through `reserve()` and `settle()` in `src/server/budget`:

1. Before the call, one SQLite transaction checks the kill switch, the
   learner's daily quota and the instance's daily spend ceiling
   (`DAILY_BUDGET_USD`) against a worst-case cost. The worst case is computed
   from the input size, the role's `max_tokens` and the price.
2. After the call, the reservation is settled at the reported cost.

A call whose outcome is unknown, such as a timeout, stays counted at its worst
case. A model without a known price is never called. Each adapter makes one
call with no retries, and there is no fallback to another provider or tier.

Current daily quotas per learner (`src/server/config.ts`):

| Profile | `proofread` | `detect` | `evaluate` | `asrSeconds` |
|---|---:|---:|---:|---:|
| `guest` | 30 | 30 | 3 | 300 |
| `pilot` | 20 | 100 | 12 | 180 |
| `judge` | 30 | 30 | 30 | 300 |
| `owner` | 200 | 200 | 100 | 1800 |

Daily limits count operations except `asrSeconds`, which counts audio seconds.
The role-to-quota mapping is:

- `proofread` and dictation clean-up count as `proofread`;
- sentence detection, saved-expression suggestions, practice exercise
  generation, practice quality checks, and practice translations count as
  `detect`;
- practice situation construction and answer evaluation count as `evaluate`;
- practice speech transcription and dictation speech recognition count as
  `asrSeconds`.

When a limit is reached or AI is switched off, the editor keeps its local
checks.

## Learner text and model output

- Learner text goes to the model as delimited data. Models have no tools.
- Every response must match a strict JSON schema and is parsed again with Zod.
- Models propose text. Positions, diffs, verdicts and schedules are computed
  by deterministic code.
- Learner text is not written to logs, and learners never see raw provider
  errors.

## Visitor keys

A visitor without an invite can start a separate workspace with their own
OpenRouter key (`POST /api/access/byok`):

- The key stays in their browser and is sent with each model request in
  `X-Gloss-Provider-Key`. It is never stored or logged on the server.
- Their jobs use `openai/gpt-oss-120b`, `meta/muse-spark-1.3` and
  `meta/muse-voice-transcribe-1.0` on OpenRouter.
- Requests ask for providers that deny data collection. This is a routing
  preference, not verified zero retention.
- There are no Gloss daily quotas or operator daily/period spending ceilings
  for BYOK calls. All calls still pass the global AI switch, request-size and
  per-call cost bounds, and are limited to six reservations per minute and two
  pending calls per learner. BYOK usage does not count against hosted budgets.
- A missing or failing visitor key never falls back to the operator's
  credentials.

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
[the learning loop](learning-loop.md#5-text-sent-for-learning-features) and
[selected text capture](../ARCHITECTURE.md#selected-text-capture).
