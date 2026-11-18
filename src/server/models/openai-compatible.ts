import type { AppConfig } from "../config";
import { sendProviderRequest } from "../budget/provider-request";
import { ModelNotConfiguredError, ModelOutputError, type TokenUsage } from "./errors";
import { DEFAULT_TIMEOUT_MS, MIN_MAX_TOKENS, type MetaChatInput, type MetaChatResult } from "./meta";
import { normalizeProviderUsage } from "../usage";
import { usagePriceForProviderModel } from "../usage/prices";
import type { TextRoute } from "./access";
import { getProviderDescriptor } from "./catalog";

/** Shared OpenAI chat-completions adapter used by Meta, OpenRouter, and Groq. */
export async function openAiCompatibleChat(
  input: MetaChatInput,
  route: TextRoute,
  config: AppConfig,
): Promise<MetaChatResult> {
  if (!Number.isInteger(input.maxTokens) || input.maxTokens < MIN_MAX_TOKENS) {
    throw new RangeError("Output token budget is too small");
  }
  const descriptor = getProviderDescriptor(route.provider);
  if (!descriptor?.enabled || !descriptor.verified ||
    (descriptor.protocol !== "openai-compatible" && descriptor.protocol !== "openrouter-compatible")) {
    throw new ModelNotConfiguredError();
  }
  const baseUrl = route.provider === "meta" && !route.apiKey ? config.meta.baseUrl : descriptor.baseUrl;
  if (!baseUrl) throw new ModelNotConfiguredError();
  const apiKey = route.provider === "meta" ? route.apiKey ?? config.meta.apiKey : route.apiKey;
  if (!apiKey) throw new ModelNotConfiguredError();

  const isOpenRouter = descriptor.protocol === "openrouter-compatible";
  const body = {
    model: input.model,
    messages: input.messages,
    max_tokens: input.maxTokens,
    ...(isOpenRouter
      ? route.tier === "fast" ? { reasoning: { effort: "low" } }
        : input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {}
      : input.reasoningEffort === undefined ? {} : { reasoning_effort: input.reasoningEffort }),
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    response_format: {
      type: "json_schema",
      json_schema: { name: input.jsonSchema.name, strict: true, schema: input.jsonSchema.schema },
    },
    ...(isOpenRouter ? {
      provider: {
        require_parameters: true,
        ...(route.tier === "fast" && !route.model.startsWith("@preset/") ? { allow_fallbacks: true, sort: "throughput" } : {}),
        data_collection: "deny",
        ...(route.priceKnown !== false ? { max_price: {
          prompt: route.tier === "fast" && !route.model.startsWith("@preset/")
            ? Math.min(0.16, route.price.inputUsdPerMTok) : route.price.inputUsdPerMTok,
          completion: route.tier === "fast" && !route.model.startsWith("@preset/")
            ? Math.min(0.65, route.price.outputUsdPerMTok) : route.price.outputUsdPerMTok,
        } } : {}),
      },
    } : {}),
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  if (isOpenRouter) {
    headers.Accept = "application/json";
    headers["HTTP-Referer"] = config.publicUrl;
    headers["X-OpenRouter-Title"] = "gloss";
  }
  const response = await sendProviderRequest(`${baseUrl}/chat/completions`, {
    method: "POST",
    redirect: "error",
    headers,
    body: JSON.stringify(body),
  }, { timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: input.signal, config });

  let json: unknown;
  try { json = JSON.parse(response.bodyText); }
  catch { throw new ModelOutputError("envelope_not_json", null, response.latencyMs); }
  const envelope = isRecord(json) ? json : {};
  const format = descriptor.usageFormat;
  const usage = format === "unknown" ? null : normalizeProviderUsage(format, envelope,
    usagePriceForProviderModel(route.provider, input.model)) as TokenUsage | null;
  const choices = Array.isArray(envelope.choices) ? envelope.choices : [];
  const choice = isRecord(choices[0]) ? choices[0] : {};
  if (choice.finish_reason === "length") throw new ModelOutputError("truncated", usage, response.latencyMs);
  const message = isRecord(choice.message) ? choice.message : {};
  const content = readContent(message.content);
  if (!content) throw new ModelOutputError("empty_content", usage, response.latencyMs);
  const servingProvider = isOpenRouter && typeof envelope.provider === "string" ? envelope.provider : undefined;
  return {
    content,
    usage,
    latencyMs: response.latencyMs,
    answeredBy: { provider: route.provider, model: input.model },
    ...(servingProvider ? { servingProvider } : {}),
  };
}

function readContent(content: unknown): string | null {
  if (typeof content === "string") return content.trim() ? content : null;
  if (!Array.isArray(content)) return null;
  const text = content.map((part) => isRecord(part) && typeof part.text === "string" ? part.text : "").join("");
  return text.trim() ? text : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
