// Prices used to bound hosted calls. BYOK can call a verified catalog model
// without a local price entry; its provider-reported cost stays separate.
//
// Sources (checked November 2026); re-check before changing a model:
// - Meta: https://dev.meta.ai/docs/pricing-rate-limits
// - OpenRouter: https://openrouter.ai/api/v1/models/openai/gpt-oss-120b/endpoints
import { UnknownModelError, type TokenUsage } from "./errors";
import {
  asrCostWithSafetyMicros,
  multiplyMicroDollarsUp,
  usdPerMillionTokenCostMicros,
} from "../usage";

export interface TextPrice {
  kind: "text";
  // USD per one million tokens.
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

export interface AsrPrice {
  kind: "asr";
  usdPerMinute: number;
}

// The fast tier's default model and its price bound. OpenRouter lists about
// thirty providers for gpt-oss-120b at $0.03 to $0.35 per million input tokens
// and $0.107 to $0.95 per million output tokens. Routing may pick any of them,
// so the bound is twice the highest listed price of each kind. Presets hide
// their provider, so they use the same bound unless the operator sets prices.
export const FAST_MODEL_DEFAULT = "openai/gpt-oss-120b";
export const FAST_PRICE_DEFAULT: TextPrice = Object.freeze({
  kind: "text",
  inputUsdPerMTok: 0.7,
  outputUsdPerMTok: 1.9,
});

const mutableModelPrices: Record<string, TextPrice | AsrPrice> = {
  "muse-spark-1.3": { kind: "text", inputUsdPerMTok: 1.25, outputUsdPerMTok: 4.25 },
  // Standard mode only (no contributor variant). Same rate at any context
  // length; limits 150 RPM and 3,000,000 TPM (pricing page, checked Dec 2026).
  "muse-ember-1.1": { kind: "text", inputUsdPerMTok: 0.07, outputUsdPerMTok: 0.35 },
  // The operator's fast-tier preset routes to gpt-oss-120b; the conservative
  // gpt-oss-120b bound applies until an explicit price is configured.
  "@preset/gpt-oss-120b-balanced": FAST_PRICE_DEFAULT,
  [FAST_MODEL_DEFAULT]: FAST_PRICE_DEFAULT,
  "muse-voice-transcribe-1.0": { kind: "asr", usdPerMinute: 0.003 },
  // Provider rates checked 2026-11-20. These are used only to reserve a
  // bounded hosted call; BYOK dispatches keep provider-reported cost separate.
  // Groq: https://console.groq.com/docs/model/whisper-large-v3-turbo and
  // https://console.groq.com/docs/model/whisper-large-v3. Soniox:
  // https://soniox.com/pricing. Vercel: https://vercel.com/ai-gateway/models/microsoft/mai-transcribe-2.5
  // (checked 2026-12-28).
  // ElevenLabs: https://elevenlabs.io/pricing/api (Scribe v3 batch $0.20 per hour,
  // Scribe v3 Live realtime $0.22 per hour, billed per second).
  "scribe_v3": { kind: "asr", usdPerMinute: 0.20 / 60 },
  "scribe_v3_live": { kind: "asr", usdPerMinute: 0.22 / 60 },
  "whisper-large-v3-turbo": { kind: "asr", usdPerMinute: 0.04 / 60 },
  "whisper-large-v3": { kind: "asr", usdPerMinute: 0.111 / 60 },
  "stt-async-v6": { kind: "asr", usdPerMinute: 0.10 / 60 },
  "microsoft/mai-transcribe-2.5": { kind: "asr", usdPerMinute: 0.10 / 60 },
  // Checked 2026-12-28 on each model's own page (addresses in usage/prices.ts).
  "gpt-transcribe": { kind: "asr", usdPerMinute: 0.0045 },
  "voxtral-mini-transcribe-3-1": { kind: "asr", usdPerMinute: 0.0035 },
  "gemini-transcribe-1": { kind: "asr", usdPerMinute: 0.0032 },
  // All three OpenRouter upstreams (Azure, Google, Meta) list the same rate, checked 2026-12-24:
  // https://openrouter.ai/api/v1/models/meta/muse-ember-1.1/endpoints
  "meta/muse-ember-1.1": { kind: "text", inputUsdPerMTok: 0.07, outputUsdPerMTok: 0.35 },
  "meta/muse-spark-1.3": { kind: "text", inputUsdPerMTok: 1.25, outputUsdPerMTok: 4.25 },
  "meta/muse-voice-transcribe-1.0": { kind: "asr", usdPerMinute: 0.003 },
};

export const MODEL_PRICES: Record<string, TextPrice | AsrPrice> = Object.freeze(
  Object.fromEntries(Object.entries(mutableModelPrices).map(([model, price]) => [model, Object.freeze(price)])),
) as Record<string, TextPrice | AsrPrice>;

export function textPrice(model: string): TextPrice {
  const price = Object.hasOwn(MODEL_PRICES, model) ? MODEL_PRICES[model] : undefined;
  if (!price || price.kind !== "text") throw new UnknownModelError(model);
  return price;
}

export function asrPrice(model: string): AsrPrice {
  const price = Object.hasOwn(MODEL_PRICES, model) ? MODEL_PRICES[model] : undefined;
  if (!price || price.kind !== "asr") throw new UnknownModelError(model);
  return price;
}

function costAtPrice(price: TextPrice, inputTokens: number, outputTokens: number): number {
  return usdPerMillionTokenCostMicros([
    { tokens: inputTokens, usdPerMillionTokens: price.inputUsdPerMTok },
    { tokens: outputTokens, usdPerMillionTokens: price.outputUsdPerMTok },
  ]);
}

// `price` overrides the table for routes whose price comes from configuration.
export function textCostMicros(
  model: string,
  inputTokens: number,
  outputTokens: number,
  price: TextPrice = textPrice(model),
): number {
  return costAtPrice(price, inputTokens, outputTokens);
}

export function estimateMaxCostMicros(
  model: string,
  inputChars: number,
  maxTokens: number,
  price?: TextPrice,
): number {
  if (!Number.isSafeInteger(inputChars) || inputChars < 0 || !Number.isSafeInteger(maxTokens) || maxTokens < 1) {
    throw new RangeError("inputChars and maxTokens must be non-negative safe integers");
  }
  const inputTokens = Math.ceil(inputChars * 3 + 600);
  return multiplyMicroDollarsUp(textCostMicros(model, inputTokens, maxTokens, price), 5, 4);
}

// Only a positive provider-reported amount lowers the reservation. Computed
// estimates stay on the usage record and never become a settled charge.
export function settledTextCostMicros(
  _price: TextPrice,
  usage: TokenUsage | null,
  maxCostMicros: number,
): number {
  const reported = usage?.reportedCostMicros;
  return typeof reported === "number" && Number.isSafeInteger(reported) && reported > 0
    ? reported
    : maxCostMicros;
}

export function asrCostMicros(model: string, seconds: number, price: AsrPrice = asrPrice(model)): number {
  return asrCostWithSafetyMicros(seconds, price.usdPerMinute);
}
