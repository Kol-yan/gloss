# Providers and keys

gloss is free, and you bring your own key. Without one, spelling, grammar and punctuation
are checked on your device. For AI checks and practice, connect a provider with **Text**
below; for dictation, one with **Dictation**. Some have both. You pay the provider,
not gloss, and several of them give something for free.

Limits, prices and data rules checked on December 29, 2026. Providers change them, so
follow the links for the current numbers. How many checks a limit covers is our own count.

## If you don't want to compare

- **Checking text every day:** Muse Ember 1.1 through
  [OpenRouter](https://openrouter.ai/settings/keys). It costs about $1 to $3 per 10,000
  checks.
- **Trying gloss for free:** a [Groq](https://console.groq.com/keys) key, no card needed.
  It's fine for dictation, but the limit for checking text runs out quickly.
- **Live dictation:** [Soniox](https://console.soniox.com), paid by use.
- **Keeping text on your computer:** a [local model](models.md#local-models). It checks
  text but can't turn speech into text.

## What works in gloss now

| Provider | Text | Dictation | Free | Your data |
| --- | --- | --- | --- | --- |
| Groq | Yes | After you stop | [100 text requests and 100 dictations a day](https://console.groq.com/docs/rate-limits), with up to 2 hours of speech. No card. **Small limit:** the daily tokens last for about 75 to 95 checks. | Not used for training. Normally not stored, though some may be kept for up to 30 days to look into errors or abuse. Anyone can turn on zero data retention. [Data policy](https://console.groq.com/docs/your-data) |
| OpenRouter | Yes | After you stop | [50 requests a day on free models](https://openrouter.ai/docs/api-reference/limits), 1,000 once you have bought $10 of credits. We haven't tested those models. | Depends on the service behind each model; some may store your text. gloss has a **Zero data retention** switch for OpenRouter. [Data policy](https://openrouter.ai/docs/guides/features/zdr) |
| Vercel AI Gateway | Yes | Live and after you stop | [$5 of credit every 30 days](https://vercel.com/docs/ai-gateway/pricing). Needs a card. Covers both dictation models and GPT-OSS 120B but not Muse Ember, and stops once you buy credits. | Vercel doesn't store it or train on it. The service behind each model has its own rules. [Data policy](https://vercel.com/docs/ai-gateway/capabilities/zdr) |
| Google Gemini | Yes | After you stop | [300 dictations a day](https://aistudio.google.com/docs/rate-limits). Text is free too, but Google shows that limit only after you sign in. | Kept for a limited time to look for abuse; Google doesn't say how long. On the free plan Google also uses it to improve its products, and people may read it. The EEA, Switzerland and the UK are excepted. [Data policy](https://ai.google.dev/gemini-api/terms) |
| ElevenLabs | No | Live and after you stop | [2.5 hours of live dictation or 4.5 hours after you stop](https://elevenlabs.io/pricing/api), a month. Non-commercial use only. | Stored. Used for training unless you turn that off in your account. Only some enterprise accounts can turn off storage. [Data policy](https://elevenlabs.io/docs/eleven-api/resources/zero-retention-mode) |
| Soniox | No | Live and after you stop | No | Not used for training. Live speech isn't stored. Recordings are kept for up to 30 days unless deleted; gloss deletes yours right after use. [Data policy](https://soniox.com/docs/security-and-privacy) |
| Mistral AI | Yes | After you stop | No. The free plan [doesn't include the API](https://docs.mistral.ai/admin/billing-usage/usage-limits). | Kept for 30 days to look for abuse. Your Mistral settings decide whether it's used for training. [Data policy](https://legal.mistral.ai/terms/privacy-policy) |
| Meta | Yes | Live and after you stop | No | Meta says it doesn't train on it. We couldn't confirm how long it's kept. [Data policy](https://dev.meta.ai/legal/terms-of-service) |
| OpenAI | Yes | After you stop | No. The free tier [doesn't cover](https://developers.openai.com/api/docs/models/gpt-6-luna) the models gloss suggests. | Text is kept for up to 30 days to look for abuse, dictation isn't kept. Not used for training unless you agree. [Data policy](https://platform.openai.com/docs/guides/your-data) |
| Cerebras | Yes | No | [$5 once](https://inference-docs.cerebras.ai/support/rate-limits), after you add a card. It expires in 30 days. | Cerebras says it doesn't store it or train on it. [Data policy](https://www.cerebras.ai/privacy-policy) |
| DeepSeek | Yes | No | Its [pricing page](https://api-docs.deepseek.com/quick_start/pricing) doesn't promise any. | May be used to improve its services unless you opt out. We couldn't confirm how long it's kept. [Data policy](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html) |
| [Local model](models.md#local-models) | Yes | No | Always | Stays on your computer, unless the program you use passes it to a cloud model. |

Tidying up a dictation counts as a text request. An OpenAI Compatible server of your own
does text only. Meta doesn't allow its API in
[some countries](https://dev.meta.ai/legal/geographic-use-policy), Russia, Belarus and
China among them.

## Languages

gloss checks English. You can add French, German, Italian, Portuguese, Russian and Spanish
in Settings. Dictation isn't tied to that list: the speech model works out the language
itself. In spoken practice you answer in English, so there gloss tells Muse Voice
Transcribe to expect English.

Treat a provider's list as a promise, not a limit. Some models understand languages their
provider doesn't list, and some providers publish no list at all. If you add a language
that a speech model's list doesn't have, gloss says so beside the model. You can still
choose it.

| Speech model | What the provider says about these seven languages |
| --- | --- |
| Soniox Async, Soniox Real-time | [Lists all seven](https://soniox.com/docs/stt/concepts/supported-languages) |
| Scribe v3, Scribe v3 Live | [Lists all seven](https://elevenlabs.io/docs/capabilities/speech-to-text) for Scribe v3. For Live it only gives the same number, over 90 languages. |
| MAI-Transcribe 2.5, MAI-Transcribe 2 Streaming | [Lists all seven](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/mai-transcribe) for 2.5 and 2. For 2 Streaming it only gives the same number as for 2, 60 languages. |
| Gemini Transcribe 1 | [Lists all seven](https://aistudio.google.com/docs/models/gemini-transcribe-1) |
| Voxtral Mini Transcribe 3.1 | [Lists all seven](https://docs.mistral.ai/studio/audio/specs-and-limits/languages) for 3.0. For 3.1 it only gives the same number, 54 languages. |
| Muse Voice Transcribe | [Lists six](https://dev.meta.ai/docs/speech-to-text). Russian isn't listed, but it may still work. |
| Whisper Large v3 Turbo, Whisper Large v3 | [No list](https://console.groq.com/docs/speech-to-text). Groq calls them multilingual. |
| GPT-Transcribe | [No list](https://developers.openai.com/api/docs/guides/speech-to-text) |

For text models, providers rarely publish a language list. Our own tests of checking text
are in English only, so we can't yet say how well a model does in the other six.

## Not in gloss yet

We read about these on their own sites and haven't connected them.

| Service | For | Free | Your data |
| --- | --- | --- | --- |
| [Deepgram](https://deepgram.com/pricing) | Dictation | $200 once, no card | Used for training [unless each request opts out](https://developers.deepgram.com/trust-security/your-data) |
| [Speechmatics](https://www.speechmatics.com/pricing) | Dictation | $100 for a year, no card | Not used for training by default. Live speech isn't stored. |
| [Gladia](https://www.gladia.io/pricing) | Dictation | €50 for a year | Used for training unless you turn that off |
| [Speechify Homer](https://speechify.ai/pricing) | Dictation | By our count about 11 hours a month, no card. Lists only English. | Speechify says it [stores neither speech nor text](https://docs.speechify.ai/build/guides/dictation/overview) |
| [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/) | Text and dictation | $0.11 a day. **Small limit:** about 110 to 130 checks. | [Not stored and not used for training](https://developers.cloudflare.com/workers-ai/platform/privacy/) |

## Did we miss something?

If you know another provider, a limit has changed, or a model handles a language its
provider doesn't list, [tell us](https://github.com/Kol-yan/gloss/issues/new/choose).
Please link the provider's own page, or say what you tried and how it went.
