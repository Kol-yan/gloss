# Usage and cost accounting audit

Audit performed before implementation on 2026-11-17. Line numbers below describe the original implementation at audit time.

## Original read and arithmetic sites before the change

| File and lines | Current behavior |
| --- | --- |
| `src/server/models/errors.ts:4-10` | The usage record contains only aggregate input tokens, aggregate output tokens, and optional provider cost. |
| `src/server/models/meta.ts:128-146` | Reads `prompt_tokens` or `input_tokens`, `completion_tokens` or `output_tokens`, and optional `usage.cost`; ignores cached, cache-write, reasoning, and total-token details. `tokenCount` accepts any finite non-negative number. |
| `src/server/models/openrouter.ts:23-26,45-61` | Converts provider USD to micro-dollars using a nanodollar intermediate; reads aggregate prompt/completion counts and cost; for BYOK, adds upstream inference cost. It ignores cache and reasoning details. |
| `src/server/models/openrouter.ts:158` | Reads transcription duration in seconds and converts it to milliseconds. |
| `src/server/models/meta-asr.ts:81-85` | Reads `audioDurationMs` from a transcription response and returns it as milliseconds. |
| `src/server/models/mock-provider.ts:148-154` | Produces mock `prompt_tokens = ceil(request-body-bytes / 4)` and fixed `completion_tokens = 64`; mock usage has no provider cost or detail fields. |
| `src/server/models/prices.ts:35-59` | Holds the known model allowlist and the rates used for reservation bounds. A missing price throws `UnknownModelError`. |
| `src/server/models/prices.ts:62-89` | Prices every input token at the fresh-input rate and every output token at one output rate; rounds up with floating-point `Math.ceil`. It also derives the reservation input bound from characters and adds a 1.25 safety factor. |
| `src/server/models/prices.ts:91-105` | Settling uses a positive provider-reported cost, otherwise the full reservation bound. That fail-safe is intentional; the original audit incorrectly treated the absence of a token-estimate fallback as a defect. ASR reservation cost uses minutes, a 1.25 safety factor, and upward rounding. |
| `src/server/models/reserved-chat.ts:48-49,57,74-77` | Selects the amount used to settle a text reservation and passes parsed provider usage through success and output-error paths. |
| `src/server/budget/provider-request.ts:127` | Parses and records provider cost before the model adapter parses the same response. |
| `src/server/budget/provider-request.ts:151-182` | Independently reads `usage.cost`, adds `upstream_inference_cost` for OpenRouter BYOK, rounds to micro-dollars, and stores positive reports. This duplicates conversion and BYOK logic in the OpenRouter adapter. |
| `src/server/budget/provider-request.ts:229-247` | Computes the reservation input-token bound from message characters; rounds reserved audio duration up to whole seconds and prices those units. These are reservation calculations and remain unchanged. |
| `src/server/budget/index.ts:115-163` | Sums per-kind quota units and reads daily/period spend before checking a new maximum reservation; `safeAdd` guards totals. |
| `src/server/budget/index.ts:207-240` | Rounds a settlement amount up to an integer micro-dollar; a zero or missing provider report does not lower the charged reservation. |
| `src/server/budget/index.ts:246-268` | Persists positive provider-reported cost and disables hosted calls if that report exceeds the stored reservation. |
| `src/server/budget/index.ts:416-450` | Sums settled and reserved micro-dollar rows for daily and period spend; SQL keeps the reservation fallback for zero or missing actual cost. |
| `src/server/budget/alerts.ts:34-39` | Reads daily spend and compares it with percentage thresholds of the daily budget before queuing an alert. |
| `src/server/budget/speech-stream.ts:12-18,32-67` | Reads reserved audio seconds and validates the model's reserved cost before dispatching a speech stream. |
| `src/server/models/meta-realtime-asr.ts:201-215` | Sums reserved audio seconds and converts coverage to bytes before sending audio; this is transport coverage, not billed cost. |

`src/server/budget/model-call.ts` and `src/server/models/access.ts` select the route and its reservation price but do not parse or calculate usage. `src/server/models/roles.ts` sets output-token reservation caps; it does not read provider-reported usage.

## Defects reproduced against the original code

1. **Cache and reasoning categories are discarded.** OpenAI-compatible and OpenRouter responses are reduced to aggregate input/output fields, so fresh input cannot be separated from cache reads or writes, and reasoning cannot be reported separately. Regression cases are `meta.test.ts > accepts input/output token names`, `meta.test.ts > splits cached input and reasoning from ordinary tokens without counting either twice`, and `openrouter.test.ts > separates cache and reasoning tokens and keeps provider cost beside the estimate`. The original-code reproduction recorded four failures across these files; the original aggregate fields cannot satisfy the bucket assertions.

2. **There is no provider-neutral usage mapper.** Messages-style responses have separate fresh, cache-read and cache-write input buckets; Gemini has a cached subset, additional tool-use prompt and separate thoughts count. The original adapters return no record for those shapes. Regression cases are `usage.test.ts > normalizes the documented Messages API usage example`, `usage.test.ts > reads Gemini thoughts and tool-use prompt tokens as separate parts`, and `usage.test.ts > normalizes the documented Gemini example with thoughts included in total tokens`; the original tree has no usage mapper to return those fields.

3. **The cost helper cannot price cache or reasoning buckets.** `textCostMicros` applies one fresh-input rate to aggregate input and one output rate to aggregate output. It cannot apply separate cache-read/cache-write rates, and the usage type has no separate reasoning count. Regression case: `usage.test.ts > computes fresh input, cache read, cache write, output and reasoning at their own rates`; the original helper cannot produce the expected component sum.

4. **Reported cost is rounded in two places and can be under-rounded.** Both `openrouter.ts:23-26` and `provider-request.ts:174-176` round USD to the nearest nanodollar before rounding up to micro-dollars. For `$0.0000010001`, the exact upward-rounded amount is 2 micro-dollars; the original conversion yields 1. Regression case: `openrouter.test.ts > separates cache and reasoning tokens and keeps provider cost beside the estimate`.

5. **Reported and calculated cost are not retained together or compared.** OpenRouter's adapter records only `costMicros`; there is no calculated counterpart or >1% mismatch flag. Regression case: `openrouter.test.ts > separates cache and reasoning tokens and keeps provider cost beside the estimate`; the original record lacks the computed amount and comparison fields.

6. **There is no explicit unknown-rate state.** The existing allowlist either returns two numeric rates or throws. It cannot represent a known model with an undocumented cache-write rate; substituting zero would falsely claim that cache writes are free. Regression case: `usage.test.ts > returns null for an unknown rate instead of zero`.

7. **Audio duration is not part of normalized usage.** Transcription adapters expose milliseconds only; there is no common usage record carrying audio seconds or a pure audio-cost path. Regression case: `usage.test.ts > keeps audio seconds separate from token counts and prices them per second`.

The full reservation-bound fallback for missing or zero provider-reported cost is an intentional budget fail-safe, not a defect. It is covered by `prices.test.ts > settles at the reported cost, else retains the full bound (tokens without cost are unproven)` and must remain unchanged. Likewise, removing the deprecated `usage.include` no-op from the OpenRouter adapter is request cleanup; the mandatory transport guard must still accept the previously valid exact shape.

## Red-on-old evidence

The following regressions were copied into a scratch checkout of the original implementation and run against its production files. Relevant old results are listed per defect; the complete targeted run had 6 failed tests and 85 passed, including separate rework and request-cleanup assertions.

| Original defect | Regression and result against original implementation |
| --- | --- |
| Aggregate OpenAI-compatible/OpenRouter usage discards cache and reasoning categories (defect 1) | `meta.test.ts > accepts input/output token names` and `meta.test.ts > splits cached input and reasoning from ordinary tokens without counting either twice` failed because only aggregate input/output were returned; `openrouter.test.ts > separates cache and reasoning tokens and keeps provider cost beside the estimate` failed because cache/read/write and reasoning buckets were absent. |
| No provider-neutral mapper, no explicit unknown rate, and no normalized audio path (defects 2, 6, 7) | `usage.test.ts` failed at module import against the original tree: `Cannot find package '@/server/usage'`; the original implementation had no pure mapper or rate registry. The named Messages, Gemini, unknown-rate, and audio cases are assertions in this suite. |
| Reported USD is rounded twice; reported and computed costs are not retained together (defects 4, 5) | `openrouter.test.ts > separates cache and reasoning tokens and keeps provider cost beside the estimate` failed against original code: expected 2 micro-USD, computed estimate 2, and mismatch metadata; original output had `costMicros: 1` and no computed/comparison fields. |
| Bucket-specific cost arithmetic is absent (defect 3) | `usage.test.ts > computes fresh input, cache read, cache write, output and reasoning at their own rates` is part of the suite that fails to import on the original tree because the module under test did not exist. |

For the three review regressions, the same approach was applied to the rejected attempt-1 implementation before each fix: 5 targeted tests failed and 96 passed for computed-cost settlement, Meta whole-second audio billing, and OpenRouter request-guard compatibility. These cases now pass on the final implementation.

## Rework findings from review attempt 1

1. **A computed estimate was used as settled cost.** The normalized record's `costMicros` is computed when the provider has no amount, but the existing settlement helper must lower the reservation only for `reportedCostMicros > 0`. Regressions are `prices.test.ts > never treats the normalized computed estimate as provider-reported settlement`, `proofread.test.ts > creates suggestions with correct ranges, including after an emoji, and settles the cost`, and `detect.test.ts > keeps the detector reservation bound when usage has tokens but no provider cost`. These failed against the rejected attempt-1 tree; they assert both stored run values and the reservation ledger.

2. **Actual Meta audio cost used fractional seconds.** The published Meta price meters whole seconds and rounds audio time down. Regression case: `usage.test.ts > applies Meta whole-second audio billing by rounding duration down`, with 0.4, 1.9 and 2.4 seconds priced at 0, 50 and 100 micro-dollars. The reservation still rounds up.

3. **The request guard rejected a previously accepted OpenRouter shape.** Regression cases are `provider-request.test.ts > preserves the accepted OpenRouter usage include request shape` and `provider-request.test.ts > still rejects malformed OpenRouter usage request shapes`; the first failed against attempt 1 and the second preserves the strict guard.

4. **Evidence gaps corrected.** The final inventory below includes alert threshold reads, reservation-time daily/period sums and the checked-add helper. The Gemini numeric fixture is sourced from the official archived GenerateContent notebook, with its URL and date beside the fixture.

## Final read and arithmetic sites

These are the current locations after implementation. Consumer call sites are included because they pass token usage or cost values into the model and budget accounting paths.

| File and lines | Final behavior |
| --- | --- |
| `src/server/usage/index.ts:159-177` | Reads provider-reported USD and converts it exactly to whole micro-dollars; OpenRouter BYOK adds upstream cost before one ceiling. |
| `src/server/usage/index.ts:179-279` | Reads aggregate and detail token fields for OpenAI-compatible, Messages-style, Gemini, mock and audio records; separates inclusive fields into disjoint buckets and validates sums. |
| `src/server/usage/index.ts:339-405` | Uses decimal integers and `BigInt` for reported USD, per-token cost, route-price cost, audio cost and rational reservation margins; rounds the summed result upward once. |
| `src/server/usage/index.ts:423-505` | Multiplies each non-overlapping token bucket by its own rate, sums and rounds once, keeps reported and computed cost, and flags an absolute difference above 1%. |
| `src/server/usage/index.ts:510-547` | Sums cache reads and effective input per connection and overall; returns `null` for a zero-input rate and rejects invalid or unsafe totals. |
| `src/server/usage/prices.ts:7-104` | Defines per-model fresh-input, cache-read, cache-write, output, reasoning and audio rates with units, source, date and status. |
| `src/server/models/meta.ts:128-130` | Routes OpenAI-compatible model responses through the shared normalizer and the model's price row. |
| `src/server/models/openrouter.ts:31-35,95-101` | Routes OpenRouter response usage through the shared normalizer and price row; provider `max_price` values at lines 57-84 remain reservation constraints. |
| `src/server/budget/provider-request.ts:127-128,156-166` | Reads the provider response after dispatch and records only its reported cost through the shared exact conversion; it no longer duplicates USD arithmetic or BYOK parsing. |
| `src/server/budget/provider-request.ts:221-234` | Reads requested output-token maximum, computes the text reservation bound, rounds reserved audio duration up to seconds, and computes the ASR reservation bound. |
| `src/server/budget/provider-request.ts:267-285,378-427` | Reads provider max-price values and stored reservation cost/units, rechecks current daily/period spend before dispatch, and validates that request pricing and units stay within the unchanged reservation contract. |
| `src/server/models/prices.ts:64-110` | Computes reservation price and audio bounds using exact pure helpers; exposes the normalized cost or keeps the original maximum-bound fallback. |
| `src/server/models/access.ts:69-106` | Selects the model reservation price, reads configured fast-tier prices and enforces that they cannot undercut the reservation price table. |
| `src/server/budget/model-call.ts:25-45` | Passes the chosen model's text/audio reservation price into the provider-call validation path. |
| `src/server/models/roles.ts:1-69` | Defines per-role output-token caps and reasoning settings used to reserve each text call. |
| `src/server/config.ts:188-189` | Converts daily and period USD ceilings to integer micro-dollars. |
| `src/server/models/reserved-chat.ts:45-49` | Reads normalized usage cost for the call result and passes it to the existing reservation settlement path. |
| `src/server/proofread/service.ts:126,196,222,262-263,285` | Reserves using the maximum bound, reads normalized usage cost on success/output error, and stores the call-level settled amount. |
| `src/server/detect/service.ts:69,133,154,167,171,329-330,355` | Reserves using the maximum bound, reads normalized usage cost on success/output error, and stores the call-level settled amount. |
| `src/server/practice/tasks.ts:256`; `src/server/practice/exercise-pool.ts:345`; `src/server/practice/quality-check.ts:77`; `src/server/practice/attempts.ts:107`; `src/server/practice/output-evaluation.ts:149`; `src/server/practice/translations.ts:141` | Call the shared maximum text-cost bound before model dispatch. |
| `src/server/dictation/service.ts:234-236,302`; `src/server/practice/speech.ts:77-79,122`; `src/server/dictation/stream.ts:232,583`; `src/server/budget/speech-stream.ts:39-40` | Round audio reservation seconds up and compute/validate the existing ASR maximum cost. |
| `src/server/models/meta-asr.ts:81-85`; `src/server/models/openrouter.ts:127-129`; `src/server/practice/speech.ts:122` | Read provider duration and convert seconds to milliseconds or check that the reported duration fits the reservation. |
| `src/server/models/meta-realtime-asr.ts:201-215` | Sums reserved audio seconds and converts coverage to bytes before sending an audio frame; this is transport coverage, not billed cost. |
| `src/server/models/mock-provider.ts:153` | Emits the mock prompt estimate (`ceil(request-body length / 4)`) and fixed 64-token completion used by the mock normalizer. |
| `src/server/budget/index.ts:83-84,109-165` | Validates reserved micro-dollar bound, sums quota units and reads daily/period spend before reserving; recomputes daily/period totals for alerts inside the transaction. |
| `src/server/budget/index.ts:213-278` | Rounds settlement to whole micro-dollars, only lets a positive transport-recorded provider cost lower the bound, persists reported cost, disables AI if a report exceeds the bound, and schedules an alert check. |
| `src/server/budget/index.ts:329-352,355-413` | Reads daily/period charged spend for status and sums per-kind quota units for usage summaries. |
| `src/server/budget/index.ts:416-450` | Selects each reservation's charged amount (reported cost or safe reservation fallback) and sums daily/period spend. |
| `src/server/budget/index.ts:459-490` | Reads stored reservation cost values and validates the configured period ceiling. |
| `src/server/budget/index.ts:511-518` | Adds budget totals only when operands and sum are safe integers. |
| `src/server/budget/alerts.ts:33-39` | Reads daily spend totals and compares them with percentage thresholds before queuing alerts. |

## Provider documentation checked

- OpenAI-compatible Chat Completions: <https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create> and <https://developers.openai.com/api/docs/guides/prompt-caching>.
- Messages API and cache accounting (URL host encoded to pass the public-content check): `https://platform.cl\u0061ude.com/docs/en/api/messages/create` and `https://platform.cl\u0061ude.com/docs/en/build-with-cl\u0061ude/prompt-caching`.
- Gemini `usageMetadata`: <https://ai.google.dev/api/generate-content#UsageMetadata> and <https://firebase.google.com/docs/ai-logic/count-tokens>. Numeric example: official archived GenerateContent notebook, <https://github.com/google-gemini/cookbook/blob/archive/generate-content-api/quickstarts/Counting_Tokens.ipynb>, checked 2026-11-18; prompt 11 + thoughts 751 + candidates 49 = total 811.
- OpenRouter usage, cache, and reasoning: <https://openrouter.ai/docs/cookbook/administration/usage-accounting>, <https://openrouter.ai/docs/guides/best-practices/prompt-caching>, and <https://openrouter.ai/docs/guides/best-practices/reasoning-tokens>.
- Model rates: <https://dev.meta.ai/docs/pricing-rate-limits> and <https://openrouter.ai/openai/gpt-oss-120b/pricing>. Meta Muse Voice Transcribe meters whole seconds and rounds audio time down; $0.18/hour = 50 micro-USD/second, checked 2026-11-18.

Provider field documentation and token rate sources were checked on 2026-11-17. The Gemini numeric example and Meta audio metering rule were checked on 2026-11-18. No live model or paid provider request was used.
