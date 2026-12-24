import type { AudioPriceRate, PriceRate, UsagePrice } from "./index";

const CHECKED_ON = "2026-11-17";
const META_PRICING_URL = "https://dev.meta.ai/docs/pricing-rate-limits";
const OPENROUTER_EMBER_URL = "https://openrouter.ai/api/v1/models/meta/muse-ember-1.1/endpoints";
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
  const source = "https://console.groq.com/docs/models";
  return Object.freeze({
    model,
    unit: "micro-USD per million tokens",
    rates: Object.freeze({
      freshInput: tokenRate(input, "known", source),
      cacheRead: tokenRate(cacheRead, "estimated", source),
      cacheWrite: unknownTokenRate(source),
      output: tokenRate(output, "known", source),
      reasoning: tokenRate(output, "estimated", source),
    }),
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
  "groq:openai/gpt-oss-20b": groqTextPrice("openai/gpt-oss-20b", 75_000, 37_500, 300_000),
  "groq:openai/gpt-oss-120b": groqTextPrice("openai/gpt-oss-120b", 150_000, 75_000, 600_000),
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
