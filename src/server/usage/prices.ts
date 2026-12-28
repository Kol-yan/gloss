import type { AudioPriceRate, PriceRate, UsagePrice } from "./index";

const CHECKED_ON = "2026-11-17";
const SPEECH_CHECKED_ON = "2026-12-25";
const GROQ_MODELS_URL = "https://console.groq.com/docs/models";
const SONIOX_PRICING_URL = "https://soniox.com/pricing";
const ELEVENLABS_PRICING_URL = "https://elevenlabs.io/pricing/api";
const VERCEL_MODELS_URL = "https://vercel.com/ai-gateway/models";
const META_PRICING_URL = "https://dev.meta.ai/docs/pricing-rate-limits";
const OPENROUTER_EMBER_URL = "https://openrouter.ai/api/v1/models/meta/muse-ember-1.1/endpoints";
const VERCEL_LIST_URL = "https://ai-gateway.vercel.sh/v1/models";
const OPENAI_TRANSCRIBE_URL = "https://developers.openai.com/api/docs/models/gpt-transcribe";
const VOXTRAL_URL = "https://docs.mistral.ai/models/voxtral-mini-transcribe-3-1";
const GEMINI_TRANSCRIBE_URL = "https://aistudio.google.com/docs/models/gemini-transcribe-1";
const OPENROUTER_PRICING_URL = "https://openrouter.ai/openai/gpt-oss-120b/pricing";

function tokenRate(
  microsPerMillionTokens: number | null,
  status: PriceRate["status"],
  sourceUrl: string,
  checkedOn = CHECKED_ON,
): PriceRate {
  return Object.freeze({
    microsPerMillionTokens,
    unit: "micro-USD per million tokens",
    status,
    sourceUrl,
    checkedOn,
  });
}

function audioRate(
  microsPerSecond: number | null,
  status: AudioPriceRate["status"],
  sourceUrl: string,
  secondRounding: AudioPriceRate["secondRounding"],
  checkedOn: string,
  extra: Pick<AudioPriceRate, "minimumSeconds" | "billedTime"> = {},
): AudioPriceRate {
  return Object.freeze({
    microsPerSecond,
    unit: "micro-USD per second",
    secondRounding,
    status,
    sourceUrl,
    checkedOn,
    ...extra,
  });
}

function unknownTokenRate(sourceUrl: string): PriceRate {
  return tokenRate(null, "unknown", sourceUrl);
}

function metaEmber11Price(model: string): UsagePrice {
  return Object.freeze({
    model,
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      freshInput: tokenRate(70_000, "known", META_PRICING_URL),
      cacheRead: tokenRate(2_000, "known", META_PRICING_URL),
      cacheWrite: unknownTokenRate(META_PRICING_URL),
      output: tokenRate(350_000, "known", META_PRICING_URL),
      reasoning: tokenRate(350_000, "estimated", META_PRICING_URL),
    }),
  });
}

function openRouterEmber11Price(model: string): UsagePrice {
  const checkedOn = "2026-12-24";
  return Object.freeze({
    model,
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      // List prices, equal at every upstream. The charge OpenRouter reports
      // with each answer takes priority.
      freshInput: tokenRate(70_000, "estimated", OPENROUTER_EMBER_URL, checkedOn),
      cacheRead: tokenRate(2_000, "estimated", OPENROUTER_EMBER_URL, checkedOn),
      cacheWrite: tokenRate(null, "unknown", OPENROUTER_EMBER_URL, checkedOn),
      output: tokenRate(350_000, "estimated", OPENROUTER_EMBER_URL, checkedOn),
      reasoning: tokenRate(350_000, "estimated", OPENROUTER_EMBER_URL, checkedOn),
    }),
  });
}

function metaTextPrice(model: string): UsagePrice {
  return Object.freeze({
    model,
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      freshInput: tokenRate(1_250_000, "known", META_PRICING_URL),
      cacheRead: tokenRate(150_000, "known", META_PRICING_URL),
      cacheWrite: unknownTokenRate(META_PRICING_URL),
      output: tokenRate(4_250_000, "known", META_PRICING_URL),
      // The public price page publishes one output rate, not a reasoning rate.
      reasoning: tokenRate(4_250_000, "estimated", META_PRICING_URL),
    }),
  });
}

function openRouterTextPrice(model: string): UsagePrice {
  return Object.freeze({
    model,
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      // OpenRouter routing may select different upstream prices. These public
      // list prices are estimates; the per-response reported charge takes priority.
      freshInput: tokenRate(30_000, "estimated", OPENROUTER_PRICING_URL),
      cacheRead: tokenRate(15_000, "estimated", OPENROUTER_PRICING_URL),
      cacheWrite: unknownTokenRate(OPENROUTER_PRICING_URL),
      output: tokenRate(150_000, "estimated", OPENROUTER_PRICING_URL),
      reasoning: tokenRate(150_000, "estimated", OPENROUTER_PRICING_URL),
    }),
  });
}

function groqTextPrice(model: string, input: number, cacheRead: number, output: number): UsagePrice {
  const source = GROQ_MODELS_URL;
  return Object.freeze({
    model,
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      freshInput: tokenRate(input, "known", source, SPEECH_CHECKED_ON),
      // Half the input price: https://console.groq.com/docs/prompt-caching
      cacheRead: tokenRate(cacheRead, "estimated", source, SPEECH_CHECKED_ON),
      cacheWrite: tokenRate(null, "unknown", source, SPEECH_CHECKED_ON),
      output: tokenRate(output, "known", source, SPEECH_CHECKED_ON),
      reasoning: tokenRate(output, "estimated", source, SPEECH_CHECKED_ON),
    }),
  });
}

// List prices of the gateway. It may send a request to another service at another
// price, so they are estimates.
function vercelTextPrice(model: string, input: number, cacheRead: number, output: number): UsagePrice {
  const rate = (micros: number | null) =>
    tokenRate(micros, micros === null ? "unknown" : "estimated", VERCEL_LIST_URL, "2026-12-28");
  return Object.freeze({
    model,
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      freshInput: rate(input), cacheRead: rate(cacheRead), cacheWrite: rate(null), output: rate(output), reasoning: rate(output),
    }),
  });
}

// Speech priced per hour of audio on the provider's own page.
function speechPrice(
  model: string,
  usdPerHour: number,
  sourceUrl: string,
  status: AudioPriceRate["status"] = "known",
  extra: Pick<AudioPriceRate, "minimumSeconds" | "billedTime"> = {},
  checkedOn = SPEECH_CHECKED_ON,
): UsagePrice {
  const none = tokenRate(null, "unknown", sourceUrl, checkedOn);
  return Object.freeze({
    model,
    unit: "micro-USD per million tokens",
    rates: Object.freeze({ freshInput: none, cacheRead: none, cacheWrite: none, output: none, reasoning: none }),
    // Four decimals: a long binary fraction would round a whole cost up.
    audio: audioRate(Math.round((usdPerHour * 1e10) / 3600) / 1e4, status, sourceUrl, "fractional", checkedOn, extra),
  });
}

const META_VOICE_PRICE = audioRate(50, "known", META_PRICING_URL, "floor", CHECKED_ON);
const OPENROUTER_VOICE_PRICE = audioRate(
  50,
  "known",
  "https://openrouter.ai/meta/muse-voice-transcribe-1.0",
  "fractional",
  CHECKED_ON,
);
const OPENROUTER_VOICE_USAGE_PRICE: UsagePrice = Object.freeze({
  model: "meta/muse-voice-transcribe-1.0",
  unit: "micro-USD per million tokens",
  rates: Object.freeze({
    freshInput: unknownTokenRate(META_PRICING_URL),
    cacheRead: unknownTokenRate(META_PRICING_URL),
    cacheWrite: unknownTokenRate(META_PRICING_URL),
    output: unknownTokenRate(META_PRICING_URL),
    reasoning: unknownTokenRate(META_PRICING_URL),
  }),
  audio: OPENROUTER_VOICE_PRICE,
});

export const USAGE_PRICES: Readonly<Record<string, UsagePrice>> = Object.freeze({
  "muse-spark-1.3": metaTextPrice("muse-spark-1.3"),
  "muse-ember-1.1": metaEmber11Price("muse-ember-1.1"),
  "meta/muse-spark-1.3": metaTextPrice("meta/muse-spark-1.3"),
  "openai/gpt-oss-120b": openRouterTextPrice("openai/gpt-oss-120b"),
  "@preset/gpt-oss-120b-balanced": openRouterTextPrice("@preset/gpt-oss-120b-balanced"),
  "groq:openai/gpt-oss-20b": groqTextPrice("openai/gpt-oss-20b", 170_000, 85_000, 360_000),
  "groq:openai/gpt-oss-120b": groqTextPrice("openai/gpt-oss-120b", 330_000, 165_000, 710_000),
  // "$0.04 per hour", "$0.111 per hour", and at least 10 seconds for each request:
  // https://console.groq.com/docs/speech-to-text
  "groq:whisper-large-v3-turbo": speechPrice("whisper-large-v3-turbo", 0.04, GROQ_MODELS_URL, "known", { minimumSeconds: 10 }),
  "groq:whisper-large-v3": speechPrice("whisper-large-v3", 0.111, GROQ_MODELS_URL, "known", { minimumSeconds: 10 }),
  // "$0.54 per hour of audio" live, "$0.10 per hour of audio" after stopping.
  "vercel:microsoft/mai-transcribe-2-streaming": speechPrice("microsoft/mai-transcribe-2-streaming", 0.54,
    `${VERCEL_MODELS_URL}/microsoft/mai-transcribe-2-streaming`),
  "vercel:microsoft/mai-transcribe-2.5": speechPrice("microsoft/mai-transcribe-2.5", 0.10,
    `${VERCEL_MODELS_URL}/microsoft/mai-transcribe-2.5`),
  // No longer offered; dictations made with it stay in the usage of past days.
  "vercel:microsoft/mai-transcribe-2": speechPrice("microsoft/mai-transcribe-2", 0.10,
    `${VERCEL_MODELS_URL}/microsoft/mai-transcribe-2`),
  // Soniox bills tokens and gives "about" an hourly price, so these are estimates.
  // Live time is the time the stream is open: https://docs.soniox.com/stt/rt/connection-keepalive
  "soniox:stt-rt-v6": speechPrice("stt-rt-v6", 0.12, SONIOX_PRICING_URL, "estimated", { billedTime: "connection" }),
  "soniox:stt-async-v6": speechPrice("stt-async-v6", 0.10, SONIOX_PRICING_URL, "estimated"),
  // "$0.20 per hour" for a recording, "$0.22 per hour" live, per second with no minimum.
  "elevenlabs:scribe_v3": speechPrice("scribe_v3", 0.20, ELEVENLABS_PRICING_URL),
  "elevenlabs:scribe_v3_live": speechPrice("scribe_v3_live", 0.22, ELEVENLABS_PRICING_URL),
  // "$0.0045 / minute"
  "openai:gpt-transcribe": speechPrice("gpt-transcribe", 0.27, OPENAI_TRANSCRIBE_URL, "known", {}, "2026-12-28"),
  // "$0.0035 / Min"
  "mistral:voxtral-mini-transcribe-3-1": speechPrice("voxtral-mini-transcribe-3-1", 0.21, VOXTRAL_URL, "known", {}, "2026-12-28"),
  // Google bills tokens and gives "approximately $0.0032 per min" for both sides.
  "gemini-compatible:gemini-transcribe-1": speechPrice("gemini-transcribe-1", 0.192, GEMINI_TRANSCRIBE_URL, "estimated", {}, "2026-12-28"),
  "vercel:meta/muse-ember-1.1": vercelTextPrice("meta/muse-ember-1.1", 70_000, 2_000, 350_000),
  "vercel:openai/gpt-oss-120b": vercelTextPrice("openai/gpt-oss-120b", 100_000, 100_000, 500_000),
  "openrouter:meta/muse-ember-1.1": openRouterEmber11Price("meta/muse-ember-1.1"),
  "openrouter:openai/gpt-oss-20b": openRouterTextPrice("openai/gpt-oss-20b"),
  "openrouter:openai/gpt-oss-120b": openRouterTextPrice("openai/gpt-oss-120b"),
  "muse-voice-transcribe-1.0": Object.freeze({
    model: "muse-voice-transcribe-1.0",
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      freshInput: unknownTokenRate(META_PRICING_URL),
      cacheRead: unknownTokenRate(META_PRICING_URL),
      cacheWrite: unknownTokenRate(META_PRICING_URL),
      output: unknownTokenRate(META_PRICING_URL),
      reasoning: unknownTokenRate(META_PRICING_URL),
    }),
    audio: META_VOICE_PRICE,
  }),
  "meta/muse-voice-transcribe-1.0": OPENROUTER_VOICE_USAGE_PRICE,
  "openrouter:meta/muse-voice-transcribe-1.0": OPENROUTER_VOICE_USAGE_PRICE,
});

export function usagePriceForModel(model: string): UsagePrice | undefined {
  return Object.hasOwn(USAGE_PRICES, model) ? USAGE_PRICES[model] : undefined;
}

export function usagePriceForProviderModel(provider: string, model: string): UsagePrice | undefined {
  const key = `${provider}:${model}`;
  if (Object.hasOwn(USAGE_PRICES, key)) return USAGE_PRICES[key];
  if (provider === "openrouter" && model.startsWith("meta/")) return undefined;
  return provider === "meta" || provider === "openrouter" ? usagePriceForModel(model) : undefined;
}
