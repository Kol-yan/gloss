import type { AppConfig } from "../config";
import { ModelOutputError, type TokenUsage } from "./errors";
import { sendProviderRequest } from "../budget/provider-request";
import { DEFAULT_TIMEOUT_MS, MIN_MAX_TOKENS, type MetaChatInput, type MetaChatResult } from "./meta";
import { ASR_TIMEOUT_MS, type MetaTranscribeInput, type MetaTranscribeResult } from "./meta-asr";
import { asrPrice } from "./prices";
import { providerKey, type TextRoute } from "./access";
import { normalizeProviderUsage, usagePriceForModel } from "../usage";

const BASE_URL = "https://openrouter.ai/api/v1";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function parseEnvelope(body: string, latencyMs: number): Record<string, unknown> {
  try {
    return record(JSON.parse(body));
  } catch {
    throw new ModelOutputError("envelope_not_json", null, latencyMs);
  }
}

function providerName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= 100 && !/[\u0000-\u001f\u007f]/.test(name)
    ? name
    : undefined;
}

function usageFrom(value: unknown, model: string): TokenUsage | null {
  return normalizeProviderUsage("openrouter", { usage: value }, usagePriceForModel(model));
}

function headers(apiKey: string, config: AppConfig): Record<string, string> {
  return { Authorization: `Bearer ${providerKey(apiKey)}`, Accept: "application/json",
    "HTTP-Referer": config.publicUrl, "X-OpenRouter-Title": "gloss" };
}

export async function openRouterChat(
  input: MetaChatInput,
  route: Extract<TextRoute, { provider: "openrouter" }>,
  config: AppConfig,
): Promise<MetaChatResult> {
  if (!Number.isInteger(input.maxTokens) || input.maxTokens < MIN_MAX_TOKENS) {
    throw new RangeError("Output token budget is too small");
  }
  // The fast tier always reasons at low effort (gpt-oss models take low,
  // medium or high, not "minimal"); the smart tier keeps the role's setting.
  const reasoning = route.tier === "fast"
    ? { reasoning: { effort: "low" } }
    : input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {};
  const provider = route.tier === "fast"
    ? route.model.startsWith("@preset/")
      ? {
        require_parameters: true,
        data_collection: "deny",
        max_price: { prompt: route.price.inputUsdPerMTok, completion: route.price.outputUsdPerMTok },
      }
      : {
        require_parameters: true,
        allow_fallbacks: true,
        data_collection: "deny",
        sort: "throughput",
        max_price: { prompt: 0.16, completion: 0.65 },
      }
      : {
        require_parameters: true,
        data_collection: "deny",
        max_price: {
          prompt: route.price.inputUsdPerMTok,
          completion: route.price.outputUsdPerMTok,
        },
      };
  const { bodyText, latencyMs } = await sendProviderRequest(`${BASE_URL}/chat/completions`, {
    method: "POST",
    redirect: "error",
    headers: { ...headers(route.apiKey, config), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: input.model,
      messages: input.messages,
      max_tokens: input.maxTokens,
      ...reasoning,
      ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
      response_format: { type: "json_schema", json_schema: {
        name: input.jsonSchema.name, strict: true, schema: input.jsonSchema.schema,
      } },
      // OpenRouter includes usage in every response; the legacy `usage.include`
      // request parameter is deprecated and has no effect.
      provider,
    }),
  }, { timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: input.signal, config });
  const json = parseEnvelope(bodyText, latencyMs);
  const servingProvider = providerName(json.provider);
  const usage = usageFrom(json.usage, input.model);
  const choice = record(Array.isArray(json.choices) ? json.choices[0] : undefined);
  if (choice.finish_reason === "length") {
    throw new ModelOutputError("truncated", usage, latencyMs, servingProvider);
  }
  const content = record(choice.message).content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.map(part => typeof record(part).text === "string" ? record(part).text : "").join("") : "";
  if (!text.trim()) throw new ModelOutputError("empty_content", usage, latencyMs, servingProvider);
  return { content: text, usage, latencyMs, servingProvider };
}

export async function openRouterTranscribe(
  input: MetaTranscribeInput,
  apiKey: string,
  config: AppConfig,
): Promise<MetaTranscribeResult> {
  asrPrice(input.model);
  const { bodyText, latencyMs } = await sendProviderRequest(`${BASE_URL}/audio/transcriptions`, {
    method: "POST",
    redirect: "error",
    headers: { ...headers(apiKey, config), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: input.model,
      input_audio: { data: Buffer.from(input.audio).toString("base64"), format: "wav" },
      language: "en",
      provider: { data_collection: "deny" },
    }),
  }, { timeoutMs: ASR_TIMEOUT_MS, signal: input.signal, config });
  const json = parseEnvelope(bodyText, latencyMs);
  if (typeof json.text !== "string") throw new ModelOutputError("no_transcript", null, latencyMs);
  const duration = json.duration;
  return { text: json.text.trim(), latencyMs,
    durationMs: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration * 1000 : null };
}
