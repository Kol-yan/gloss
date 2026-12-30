# Which models gloss uses

Spelling, grammar and punctuation are checked on your device and need no model.
AI checks, dictation and practice use the model you choose: in the Mac app, add a
key or a [local model](#local-models) under **Settings → Providers** and pick a
model per job under **Settings → Models**.

[Providers and keys](providers.md) helps you choose a key: what each one can do, what
is free, which languages it lists and what happens to your data.

## Recommended for each job

| Job | Model | Why |
|---|---|---|
| Checking your writing | Muse Ember 1.1 | 186 of 200 texts fully right, against 183 for GPT-OSS 120B on Groq, at about 1/14 of the cost |
| Editing dictation | Muse Ember 1.1 | 34 of 43 names right, level with Gemini 3.5 Flash-Lite at about a quarter of the price |
| Practice and checking answers | Muse Ember 1.1 | 59 of 60 answers judged right, against 55 for Muse Spark 1.3, which also took up to 9 seconds |
| Fallback for text | GPT-OSS 120B | Faster, with nearly the same quality |
| Live speech | Soniox, or MAI-Transcribe 2 Streaming through Vercel | Words appear while you speak |
| Speech after you stop | Whisper Large v3 Turbo on Groq | The free Groq key covers it |

The figures come from our tests on made-up texts in December 2026. Prices and free
limits are set by each provider and can change.

With an OpenRouter key, gloss starts text jobs on Muse Ember 1.1 with GPT-OSS
120B as the fallback. With only a Groq key, it uses GPT-OSS 120B. A model you
chose yourself stays. The fallback is tried once, when the main model hits a
limit or stops answering.

## Local models

A model in a program such as Ollama or LM Studio on your own computer needs no
key and costs nothing per request. It checks text, prepares practice, reviews
answers and tidies dictation; it cannot turn speech into text.

| Program | Address | Start it |
|---|---|---|
| [Ollama](https://ollama.com/download) | `http://127.0.0.1:11434/v1` | open the app, or `ollama serve` |
| [LM Studio](https://lmstudio.ai) | `http://127.0.0.1:1234/v1` | **Developer** tab, or `lms server start` |

In the Mac app, open **Settings → Providers → More text providers → Local model**
and press **Connect**. When you run gloss from source, see
[development](development.md#local-models).

- Give the model at least 8,192 tokens of context. Ollama may start with 4,096:
  `OLLAMA_CONTEXT_LENGTH=8192 ollama serve`.
- A small model can miss mistakes or suggest wrong fixes.
- Ollama's [cloud models](https://docs.ollama.com/cloud) and LM Studio's
  [other devices](https://lmstudio.ai/docs/lmlink) use the same address, and then
  your text leaves the computer.

## Models on this Mac

This part is in development and not in the alpha you can download yet.

The Mac app can download a model and run it itself, without another program or a
key. It checks writing and nothing else. Practice and editing dictation still
need a provider or a local model from the section above, and dictation a provider.
It needs Apple silicon and macOS 13.5 or later.

- **Choose it** in **Settings → Models → Writing**, under **On this Mac**. gloss
  recommends the one that fits your Mac. If you have no other model for text, it
  starts to work by itself after the download.
- **Storage…** says where the models are and what they take. You can move them to
  another folder or disk; they keep working while gloss moves them.
- **When the disk is away**, Writing says so. Only then a **Fallback** you set
  checks your text instead, and the text goes to that provider.

These proofreading results are from one Apple M3 Mac with 24 GB of memory, using
the same 140 texts and one request at a time. Each model ran the full set three times.

| Model | Expected mistakes corrected | Clean texts changed | Median / 95th-percentile response |
|---|---:|---:|---:|
| Qwen3.5 4B, Q4_K_M | 110 of 131 | 1 of 28 | 618 / 806 ms |
| Gemma 4 E2B, Q4_0 | 98 of 131 | 0 of 28 | 273 / 373 ms |

## What is sent where

- **Without a key** nothing is sent: checks run on your device.
- **Text:** the sentences to check, sometimes with up to 30 of your words and
  their meanings. For practice: your answer, the word and its meaning.
- **Dictation:** the audio goes to the speech provider. With editing on, the text
  and related words from your dictionary go to the text model. Audio is not saved.
- **Route:** the Mac app calls the provider directly with your key, kept in the
  macOS Keychain. Text for a model on this Mac stays on it.
- **Hide sensitive data** (on by default) keeps a sentence with a key or card
  number away from AI. It can miss some. Dictation audio is not checked.
- **Storage** differs by provider: see [Providers and keys](providers.md), or the
  window where you add a key. OpenRouter has a **Zero data retention** switch there;
  some of its services may still keep text flagged as unsafe.
