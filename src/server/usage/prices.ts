import type { AudioPriceRate, PriceRate, UsagePrice } from "./index";

const CHECKED_ON = "2026-11-17";
const AUDIO_CHECKED_ON = "2026-11-18";
const META_PRICING_URL = "https://dev.meta.ai/docs/pricing-rate-limits";
const OPENROUTER_PRICING_URL = "https://openrouter.ai/openai/gpt-oss-120b/pricing";

function tokenRate(
  microsPerMillionTokens: number | null,
  status: PriceRate["status"],
  sourceUrl: string,
): PriceRate {
  return Object.freeze({
    microsPerMillionTokens,
    unit: "micro-USD per million tokens",
    status,
    sourceUrl,
    checkedOn: CHECKED_ON,
  });
}

function audioRate(
  microsPerSecond: number | null,
  status: AudioPriceRate["status"],
  sourceUrl: string,
  secondRounding: AudioPriceRate["secondRounding"],
  checkedOn: string,
): AudioPriceRate {
  return Object.freeze({
    microsPerSecond,
    unit: "micro-USD per second",
    secondRounding,
    status,
    sourceUrl,
    checkedOn,
  });
}

function unknownTokenRate(sourceUrl: string): PriceRate {
  return tokenRate(null, "unknown", sourceUrl);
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

const VOICE_PRICE = audioRate(50, "known", META_PRICING_URL, "floor", AUDIO_CHECKED_ON);

export const USAGE_PRICES: Readonly<Record<string, UsagePrice>> = Object.freeze({
  "muse-spark-1.3": metaTextPrice("muse-spark-1.3"),
  "meta/muse-spark-1.3": metaTextPrice("meta/muse-spark-1.3"),
  "openai/gpt-oss-120b": openRouterTextPrice("openai/gpt-oss-120b"),
  "@preset/gpt-oss-120b-balanced": openRouterTextPrice("@preset/gpt-oss-120b-balanced"),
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
    audio: VOICE_PRICE,
  }),
  "meta/muse-voice-transcribe-1.0": Object.freeze({
    model: "meta/muse-voice-transcribe-1.0",
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      freshInput: unknownTokenRate(META_PRICING_URL),
      cacheRead: unknownTokenRate(META_PRICING_URL),
      cacheWrite: unknownTokenRate(META_PRICING_URL),
      output: unknownTokenRate(META_PRICING_URL),
      reasoning: unknownTokenRate(META_PRICING_URL),
    }),
    audio: VOICE_PRICE,
  }),
});

export function usagePriceForModel(model: string): UsagePrice | undefined {
  return Object.hasOwn(USAGE_PRICES, model) ? USAGE_PRICES[model] : undefined;
}
