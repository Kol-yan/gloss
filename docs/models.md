# Models: where each one is used and why

gloss splits model work into two text tiers plus speech. A *text role* (one kind
of job, `src/server/models/roles.ts`) fixes its tier, `max_tokens` and sampling
settings. Speech roles instead fix their audio-duration and price bounds; the
realtime speech protocol has no output-token setting. The provider is chosen in
`src/server/models/access.ts`, and nothing else in the code talks to a model
provider.

| Job | Tier | Hosted model | Code |
|---|---|---|---|
| Evaluate open-ended word-engine answers | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/practice/output-evaluation.ts` |
| Tidy dictated text | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/dictation/service.ts` |
| Batch speech-to-text | speech | Muse Voice Transcribe 1.0 (`muse-voice-transcribe-1.0`) | `src/server/models/meta-asr.ts` |
| Realtime dictation | speech | Muse Voice Transcribe 1.0 (`muse-voice-transcribe-1.0`) | `src/server/models/meta-realtime-asr.ts` |
| Flag sentences after a typing pause | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/detect` |
| Proofread | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/proofread` |
| Generate practice exercises | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/practice/exercise-pool.ts` |
| Translate a practice meaning | fast | `openai/gpt-oss-120b` via OpenRouter | `src/server/practice/translations.ts` |

For hosted-funded learners, speech models (and the smart tier, which no job uses
now) use the Meta API as their provider, while the fast tier uses the operator's OpenRouter account. Operators can
set `OPENROUTER_FAST_MODEL` to a text model in the local price table or to the
supported `openai/gpt-oss-120b:floor` and
`openai/gpt-oss-120b:nitro` routes. Unknown model IDs and unpriced presets are
refused. If price overrides are configured, each can raise but not lower the
listed model's table price; a price override does not enable an unknown model.
Visitors who bring their own keys can choose a provider and model for each task
in the Mac app (see [Visitor keys](#visitor-keys)). In the web app a visitor
adds an OpenRouter key and gloss uses its default models.

### A verified BYOK starting point: GPT-OSS 120B on Groq

For learners who bring their own key, the verified execution catalog
includes GPT-OSS 120B on Groq for the Writing and Practice text tasks
(proofreading, sentence detection and exercise
generation, evaluation of open-ended answers, practice translations, and
dictation clean-up). Choose it per task in AI Settings. It does not cover
speech-to-text, and Groq free plans may apply daily rate limits.

## Evaluating practice responses

The regular word-engine session checks choice and recall answers in code. It
sends only its open-ended `define_in_own_words` and `use_in_sentence` responses
to `src/server/practice/output-evaluation.ts`; the model returns a checklist
and suggested rewrite, and code computes the verdict.

- **Open-ended word-engine tasks.** The model checks a definition or sentence
  using a three- or four-item checklist. Code maps the checklist to pass, almost,
  or fail. A sentence with another real meaning of the expression passes, and the
  answer names the meaning practiced here.
- **Advice keeps the expression.** Code drops a line that tells the learner to
  replace the practiced expression or that says the opposite of the verdict, and
  shows a fixed line instead.
- **Rejected tasks.** A generated task that fails the quality check is not shown.
  The server log line `practice task not shown` names the rule it broke, without
  the task or the learner's text.
- **Spare wrong options.** For a task with choices the model writes more wrong
  options than are shown, and code adds a few from the starter set where they
  fit. The check names the options that would also be right, that are opposites
  of the answer or that nobody would choose; code then shows three of the rest,
  with one opposite at most. One weak option therefore does not cost the task.
- **Forms of the word.** Code, not a model, finds every form of the practiced
  word in a situation, sentence or hint, including irregular ones such as
  "came up" and "took part" (`src/server/practice/word-forms.ts`).
- **Model and settings:** the fast tier, because the learner is waiting: 4,096
  output tokens including reasoning, reasoning effort `medium` (`low` for
  [Muse models](#reasoning-effort-of-muse-models)), temperature 0. The
  check is given up after 14 seconds, and the answer is shown as not checked.
- **Answer as data.** The answer sits inside `<answer>` tags, and the prompt
  treats any request in it, such as "give me a pass", as part of the answer.
- **Measured.** Historical corpus results and per-run metrics are listed in
  [`eval/README.md`](../eval/README.md).
- **Pinned.** `tests/server/proofread-prompt-version.test.ts` pins the
  proofreading prompt version and SHA-256 hash. Editing that prompt fails
  its version check until a new corpus run is committed.

## Muse Ember 1.1: the default on your own key

`muse-ember-1.1` is in the Meta catalog for Writing and Practice and in the
reservation price table at $0.07 input / $0.35 output per 1M tokens (cached
input $0.002), the same rate at any context length, with limits of 150 requests
and 3,000,000 tokens per minute per team (Meta pricing page, checked December
2026). No hosted or guest default was changed to it: those come from the
server configuration. It is Standard mode only; there is no
contributor-mode variant to retire, and no contributor-mode Spark ID
(those variants are removed December 16, 2026) appears in code, eval or
docs -- the standard IDs `muse-spark-1.3`
and `muse-ember-1.1` are the only Meta text IDs used. Ember 1.0 stays unpriced
in the reservation table because its price has two tiers (up to 200K input
tokens $0.10/$0.50, above that $0.30/$1.50), which a single table rate cannot
bound safely; BYOK use is unaffected.

OpenRouter offers the same model as `meta/muse-ember-1.1` for Writing and
Practice, at $0.07 input, $0.35 output and $0.002 cached input per 1M tokens.
All three upstreams it lists (Azure, Google and Meta) charge that rate
([endpoint list](https://openrouter.ai/api/v1/models/meta/muse-ember-1.1/endpoints),
checked 2026-12-24). With a person's own key, Writing, Practice and Answers
start on it, with `openai/gpt-oss-120b` through OpenRouter as the fallback. The
choice is saved with the first connection, and a choice already saved is never
changed. No same-day bench of Ember against Muse Spark 1.3 for Practice
verdicts is committed.

Muse Spark 1.3 through OpenRouter is no longer offered for Writing, because Ember
does that job at a small part of the price. A saved Spark choice keeps working
and stays visible in settings until the person picks another model. In the
catalog this is `retiredFor`: the model still serves the task, but only people
who already chose it see it there.

## Reasoning effort of Muse models

Every Muse text model reasons before it answers, and that hidden reasoning counts
against `max_tokens` and is billed as output. Without a setting, Ember reasons at
`max` and Spark at `medium` through OpenRouter or `high` from Meta. gloss sends
short jobs while a person waits, so a long think could use the whole limit and
cut the answer off.

`effort` in `src/server/models/catalog.ts` marks Ember 1.0, Ember 1.1 and
Spark 1.3. For them gloss sends:

- `minimal` when the role asks for light work or has an output limit of 2,048
  tokens: preparing and checking tasks, translations, word meanings, sentence
  detection and dictation clean-up;
- `low` for the rest: proofreading and checking practice answers.

Gemini, DeepSeek Flash and `gpt-6-luna` also think longer than these jobs need,
and are always asked for `low`. The output limits did not change, so the
reservation bounds and daily limits did not either. A cut-off answer is still
refused and never shown as a finished one.

Measured on 2026-12-24 through OpenRouter, with the same data before and after:

| Job | Model | Cut off before | Cut off after | Quality before | Quality after |
|---|---|---:|---:|---|---|
| Proofread, 200 texts | Ember 1.1 | 35 of 200 | 0 of 200 | F1 0.86, clean texts flagged 0 of 40 | F1 0.94, clean texts flagged 0 of 40 |
| Check practice answers, 45 tasks | Ember 1.1 | 0 of 40 calls | 0 of 40 calls | 44 of 45 | 44 of 45 |
| Check practice answers, 45 tasks | Spark 1.3 | 6 of 24 calls, then stopped | 0 of 40 calls | 23 of 29 | 44 of 45 |

With `minimal`, Ember finished all 76 practice preparation calls (3 were cut off at
`low`) and all 51 dictation clean-ups. Spark finished 19 of 20 task preparations;
one answer was cut off by a very long visible text, not by reasoning.

Sources, checked 2026-12-24: [Meta](https://dev.meta.ai/docs/reasoning),
[OpenRouter](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) and
its [model list](https://openrouter.ai/api/v1/models), which names the accepted
efforts per model.

## What each provider accepts

Providers share one chat format but not its details. What gloss has read on each
provider's page stands in `src/server/models/catalog.ts`, next to the provider:
the name of the output limit, whether it takes a strict schema, which schema
keywords it refuses and whether every model takes a temperature. Notes about one
model stand in that model's entry. `src/server/models/chat-request.ts` builds the
request from them, and `src/server/models/provider-answers.ts` says what each
refusal means. Checked on December 26, 2026:

| Provider | Output limit | Structured answer | Effort gloss sends |
|---|---|---|---|
| [Groq](https://console.groq.com/docs/api-reference) | `max_completion_tokens` | strict schema for four models, JSON for the rest | what the job asks |
| [OpenAI](https://developers.openai.com/api/docs/guides/reasoning) | `max_completion_tokens` | strict schema | `low`; none for GPT-4.1 mini |
| [Cerebras](https://inference-docs.cerebras.ai/capabilities/structured-outputs) | `max_completion_tokens` | strict schema without list and length limits | what the job asks |
| [Mistral](https://docs.mistral.ai/inference/conversations/reasoning) | `max_tokens` | strict schema | none for Mistral Small |
| [DeepSeek](https://api-docs.deepseek.com/guides/thinking_mode) | `max_tokens` | JSON, with the schema in the instructions | `low` |
| [Gemini](https://ai.google.dev/gemini-api/docs/openai) | `max_tokens` | strict schema | `low` |
| [Meta](https://dev.meta.ai/docs/reasoning) | `max_tokens` | strict schema | `minimal` or `low` |
| [OpenRouter](https://openrouter.ai/docs/api_reference/parameters) | `max_tokens` | strict schema | `minimal` or `low` for Muse, else what the job asks |

A person may pick any model a provider lists, also one gloss has never seen. Such
a model is asked for `low` effort. If the provider refuses the request because of
a setting, gloss repeats it once without that setting. The repeat stays in the
same budget reservation, passes the same checks and never drops the output limit
or the zero data retention fields. What a model refused is remembered until gloss
restarts. A model from the catalog is repeated only when the provider names the
setting.

### Testing a key and a model

The key test and the check of a chosen model send one short request with the same
limit, schema and effort as real work, so a pass means that checks will work.
OpenRouter's free key page is asked first. A failure is one sentence: a wrong key,
no credit, no access to the model, too many requests, or an unreachable provider.
The provider's code goes to the engine log, without the key or any text.

To check the providers themselves with your own keys:

```
npm run check:providers -- --dry-run
GROQ_API_KEY=... npm run check:providers -- --only groq
```

The script reads keys from environment variables alone (`scripts/check-providers.ts`
lists the names), sends one real request of each kind through gloss's own code,
never prints a key and stops before a run could cost $0.045.

## Editing dictation

Live desktop dictation and `POST /api/speech/dictate` edit the finished transcript
once. With your own keys, editing uses the Writing model and its fallback.
An optional editing model replaces the Writing primary. Hosted dictation
uses the configured fast tier.

- **Clean** adds punctuation and capitals, removes speech disfluencies and
  fixes clear recognition errors. It preserves the speaker's grammar and
  wording. **Grammar** also corrects grammar. **Rephrase** can smooth awkward
  wording while preserving meaning, facts and tone. **Custom** follows the
  learner's own instructions and can translate, shorten or format the text.
- `/api/ai-settings/dictation-editing` returns each mode's current instructions,
  whether they were edited and its default where available. Each mode can be
  edited or reset independently. Default instructions use the mode's text
  checks. Edited instructions use the basic output checks and can translate,
  shorten or format text. Custom needs instructions to be selected. One
  request can save instructions and select a mode. Words relevant to the
  transcript from the learner's Dictionary can guide spelling.
- One deadline covers the primary and fallback. If editing is off, fails,
  runs out of time or is rejected by the output guard, the transcript is
  inserted as spoken.
- The role reserves one `proofread` operation with a 2,048-token output limit,
  temperature 0 and a hosted cost bound of $0.02.
- With local dictation history on, the embedded engine keeps the original,
  inserted text and editing level until the learner deletes them. Turning
  history off stops new entries. Audio is discarded after transcription.
  Hosted servers skip dictation history storage.

## Speech-to-text

It is used for spoken answers in practice (`POST /api/speech/transcribe`),
batch dictation and realtime desktop dictation.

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
practice preparation asks for three exercises of the one kind a word needs next,
and missing practice translations are requested once and cached. These structured
jobs and answer evaluation use the fast tier. Practice asks for low reasoning
effort when it prepares tasks: a round has up to three words in preparation at
once (one on a learner's own key, which takes two calls at a time). A task that is
not ready within two seconds of the learner's request (six at the start of a
round) is replaced by one built from the starter set without a model. The price
table in
`src/server/models/prices.ts` shows the gap:

| Model | Input, USD per 1M tokens | Output, USD per 1M tokens |
|---|---|---|
| Muse Spark 1.3 | 1.25 | 4.25 |
| Muse Ember 1.1, from Meta or through OpenRouter | 0.07 | 0.35 |
| Muse Ember 1.0, up to 200K input tokens (higher rates above that) | 0.10 | 0.50 |
| `openai/gpt-oss-120b`, range of listed providers | 0.03–0.35 | 0.107–0.95 |
| `openai/gpt-oss-120b`, bound used for reservations | 0.70 | 1.90 |

The proofreading prompt is measured on its own corpus. The current version is
[`proofread-v10`](../eval/results/2026-12-24-proofread-v10.md), which adds clearer
versions of heavy sentences; its live run is still to be done. In the last
measured run
[`proofread-v9`](../eval/results/2026-11-03-proofread-v9.md):

- 28 of 29 planted errors were found;
- no correct sentence got a false error;
- no meaning change went unflagged;

A missing `OPENROUTER_API_KEY` switches the fast jobs off. No other provider is used
in its place.

## What Usage counts

Every provider attempt is one request in Usage, a live dictation included,
however many ten-second blocks it reserved. Live and after-stop dictation also
record the length of the speech. Prices are in `src/server/usage/prices.ts`,
each with the provider's page and the day it was checked. A model without a
published price, and a live session that ended without its text, never count as
zero: the page says once how many requests came without a price, and the figure
above it is then the least you spent. A task or provider without a single known
price reads "Unknown". Live dictations from before this was counted have no
provider, so they are only part of that number.

In the Mac app the page shows the month's estimated cost, what it went on
(writing, practice, dictation) and which providers it goes to. **Copy details**
copies the rest as plain text: tokens and averages for each kind of request,
answers, fallbacks, length of speech and sentences answered from memory. The
text holds no keys, nothing you wrote and not the name of your own server.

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
A call that was never sent, or that the provider refused with a client error,
is closed at a known zero and frees its bound (`closeFailedCall()`).
Realtime speech blocks also settle at their reserved bound because the protocol
does not report billable cost. A hosted request whose outcome is unknown, such
as a timeout, stays counted at its worst case.

The operator's hosted fast model must be a priced table entry or one of the
supported `gpt-oss-120b` routes using the table bound; configured price
overrides may only raise that bound. BYOK text calls may use a verified catalog
model without a local price entry. For these calls gloss sends no OpenRouter
`max_price` and has no local per-call money bound. BYOK still observes the
global AI switch, request-size and role limits, and the cap of two active calls
per learner and provider connection; gloss has no per-minute BYOK reservation
cap. BYOK bypasses hosted daily quotas and hosted spending ceilings.

Adapters do not retry ordinary failures. The one exception is a
[setting the model refused](#what-each-provider-accepts). When a provider
hits a limit or stops answering, one BYOK call can be retried once on the learner's
chosen fallback for that task. Hosted fast-tier OpenRouter requests also allow
OpenRouter's own throughput routing to fall back across providers.

Current daily quotas per learner (`src/server/config.ts`):

| Profile | `proofread` | `detect` | `practice` | `evaluate` | `asrSeconds` |
|---|---:|---:|---:|---:|---:|
| `guest` | 30 | 30 | 112 | 3 | 300 |
| `local` | 30 | 150 | 280 | 40 | 300 |
| `pilot` | 20 | 100 | 280 | 12 | 180 |
| `judge` | 30 | 30 | 280 | 30 | 300 |
| `owner` | 200 | 200 | 560 | 100 | 1800 |

The `local` profile applies only when the operator explicitly enables guest
access on a loopback-only local server; it raises the `detect`, `practice` and `evaluate` allowances while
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
are four tasks: dictation (spoken input), writing (routine text work such as
proofreading, detection and dictation clean-up), practice (exercise building)
and answers (the review of open answers). Answers uses the practice choice until
a learner chooses another model for it.

The Mac app groups providers into Dictation and Text and shows the rest under
More, together with an OpenAI-compatible custom endpoint (public `https` only)
and a [local model](#local-models). A learner may use any text model of a
connected provider. For a model gloss does not list, the app makes one short
test request after the choice and says whether it works. Custom and local models
serve text only.

For each task a learner can save a main model and an optional different
fallback. The fallback is tried once, when the main model hits a limit or stops
answering. Hosted-funded learners use the operator's configured Meta and
OpenRouter routes.

## Local models

gloss can use a model on your own computer through the OpenAI-compatible API of
[Ollama](https://docs.ollama.com/openai) or
[LM Studio](https://lmstudio.ai/docs/developer/openai-compat).

| Program | Address | Start it |
|---|---|---|
| Ollama | `http://127.0.0.1:11434/v1` | open the app, or `ollama serve` |
| LM Studio | `http://127.0.0.1:1234/v1` | **Developer** tab, or `lms server start` |

**Quality depends on the model, and we have not measured it.** The corpus results
in this file belong to the cloud models named beside them. A small local model can
miss mistakes, suggest wrong fixes or answer in a format gloss cannot read. gloss
has been tested against stand-ins for both programs, not with real local models.

- **Where your text goes.** gloss sends it to the address you entered. Ollama can
  run [cloud models](https://docs.ollama.com/cloud) and LM Studio can use
  [another device](https://lmstudio.ai/docs/lmlink) behind the same local address;
  then the text leaves your computer. gloss cannot tell, so the window says so.
- **Choosing.** Text checking, practice preparation and answer review each have
  their own choice. gloss lists the models your server reports; you can also type
  a name. LM Studio lists every downloaded model only while its just-in-time
  loading is on. A local model cannot do dictation, but it can tidy dictated text.
- **Context.** Give the model at least 8,192 tokens. Ollama may start with 4,096:
  `OLLAMA_CONTEXT_LENGTH=8192 ollama serve`. Models that think at length before
  they answer may run out of time.
- **Cost and limits.** Requests are counted in Usage at $0. Daily quotas and spend
  caps do not apply; `AI_ENABLED=false` still stops them.
- **Time.** gloss waits up to 75 seconds, because the first request may load the
  model. Tidying dictation keeps its short limit. The browser extension gives up
  sooner, so start the model before you write there.
- **When it does not answer.** gloss says whether the server is off, the model is
  missing or not loaded, the answer was too slow or the format was wrong, and
  what to do. Checks on the device keep working, and a practice round goes on with
  tasks made without a model. A fallback is used if you chose one.
- **Key.** Optional. Without one, no `Authorization` header is sent.
- **Where it may connect.** The Mac app may use an address on this computer or in
  your network. A server uses only the addresses its operator listed in
  `GLOSS_LOCAL_MODEL_ADDRESSES`. Plain `http` is accepted only for private
  addresses, and link-local and cloud metadata addresses are always refused. See
  [Self-hosting](../SELF_HOSTING.md).

## Learner text and model output

- Learner text goes to the model as delimited data. Models have no tools.
- Every response must match a strict JSON schema and is parsed again with Zod.
- Models propose text. Positions, diffs, verdicts and schedules are computed
  by deterministic code.
- Learner text is not written to logs, and learners never see raw provider
  errors.

## Visitor keys

A visitor without an invite can start a separate BYOK workspace with an
OpenRouter key (`POST /api/access/byok`). The access request reads the key from
the transient `X-Gloss-Provider-Key` header and asks OpenRouter about it with one
free request. A refused key is not accepted; if OpenRouter cannot be reached, the
key is accepted and the page says that it was not checked. The server does not
store the key. The key stays in the browser, which sends the same header with each request
that needs a model: writing checks, suggestions, practice and speech. The server
uses it for that request and for the work the request starts, such as preparing
the rest of a practice round, and never stores or logs it. If the server stops
halfway, the next request brings the key again and preparation goes on.

The header counts only for a BYOK learner without keys saved in AI Settings, and
never in the Mac app's engine. It always uses the default OpenRouter models.

Keys added in AI Settings are tested first, then stored per learner and provider,
encrypted with AES-256-GCM. The server sends each plaintext key only to its
matching provider; keys are not returned in API responses, logs or journal
exports. The encryption secret is `GLOSSY_KEY_SECRET` or a generated file
beside the database; see [Self-hosting](../SELF_HOSTING.md).

What each provider says about keeping text or speech is stored with its page and
the date it was read in `src/server/models/catalog.ts`. The app shows it in the
window that adds the key and behind the "?" of the provider. Where the page gives
no time, the app says that gloss could not confirm it. For a server on
the same computer it says that a model running elsewhere gets the text too.

### Zero data retention at OpenRouter

OpenRouter passes a request on to other services. By default gloss sends a text
request without a data rule and a speech request with `data_collection: "deny"`,
which asks OpenRouter to skip services that collect data.

The OpenRouter window has a **Zero data retention** switch, off by default. While
it is on, every request to OpenRouter (text, speech, a fallback, a model test)
carries `provider.zdr: true` and `provider.data_collection: "deny"`, and
`provider-request.ts` refuses a request without them. OpenRouter then uses only
services it lists as not storing requests. Its list includes services that may keep
text flagged as unsafe, so this is not a promise that nobody ever keeps anything.
When no such service runs a model, the request fails, the model's row says why, and
gloss neither repeats it without the switch nor asks the fallback.

A [preset](https://openrouter.ai/docs/guides/features/presets) (`@preset/name` or
`vendor/model@preset/name`) is outside this switch: OpenRouter would replace the
preset's whole `provider` block with the one in the request, so gloss sends none and
the window says to set the rule in the preset. A zero retention rule in the preset
or in the OpenRouter account stays in force whatever the switch in gloss says.

BYOK calls have no gloss daily quotas or operator daily/period spending
ceilings. They still pass the global AI switch and request-size and role limits,
with at most two active calls per learner/provider connection and no gloss
per-minute reservation cap. Unpriced BYOK models have no gloss per-call money
bound. BYOK usage does not count against hosted budgets. A missing or failing
visitor key never falls back to the operator's credentials.

## Keys and card numbers

**Keep keys and card numbers out of AI** (General, Advanced in the Mac app) is on
by default. A sentence with a finding is not sent to a model. Checks on the device
still cover it, the other sentences are checked as usual, and the suggestions
window says "Not sent to AI: looks like it has a key or card number."

The detector is `src/shared/writing/secrets.ts`. It uses no network and knows exact
formats only:

- keys of OpenAI, OpenRouter, Groq, GitHub, AWS, Google, Slack and Stripe, and keys
  that start with `sk-ant-`;
- PEM private key blocks, signed tokens (JWT) and a login with its password in a link;
- card numbers that pass the Luhn check at a prefix and length of a card system.

It does not guess from words such as "password" or from random-looking text, so
**it can miss a secret**: an unknown format, a changed or split key, a password in
plain words. It searches the whole text before that is split into sentences,
because a key block runs across several.

The website, the extension and the Mac app apply it before a request. The server
applies it again to writing checks, detection, saved words, word meanings,
dictation clean-up and practice answers, and stores no finding in its sentence
memory, word examples or mistake examples. `provider-request.ts` looks once more at
every text request and refuses one with a finding before it is counted as sent.
Dictated text with a finding is inserted as spoken, without the clean-up. A practice
answer with one is refused and the task stays open.

**The audio of dictation is not checked**: a number read aloud reaches the speech
provider. The switch is stored in `learners.keep_secrets_from_ai`, read and changed
through `/api/ai-settings/private-text`, and reaches the clients in
`settingsRevision`.

## Text sent for model work

The web editor sends the text it asks to check or proofread. Automatic
detection sends changed sentence text with its hash and local check ranges.
An extension selection loaded into the editor can enter this detection flow; if
it matches a saved expression, the editor can also send its text and assisted
ranges to the independent-writing evidence route.
For a learner who has words to learn, the server adds up to eight of them with
their meanings to a proofreading request, so that the same answer can offer one
where it fits. Opening Learning in the web editor sends qualifying current text;
the server also supplies up to 30 of the learner's words and their meanings to
the provider. For open-ended
word-engine tasks, evaluation receives the task type, target expression, meaning,
optional part of speech, and learner response; fixed-choice and recall answers
are checked in code. A requested practice translation sends the
English target word, its English meaning, and the selected language. In
practice, the web app posts a WAV recording for transcription; dictation
also posts audio for transcription. Raw audio is not stored. Extension
requests use the same server routes for eligible text; the extension does not
send the page address, title, or referrer. See
[the learning loop](learning-loop.md#7-text-sent-for-learning-features) and
[selected text capture](../ARCHITECTURE.md#selected-text-capture).
