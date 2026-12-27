import { isPresetModel } from "@/shared/ai-settings";
import type { AppConfig } from "../config";
import { sendProviderRequest, zeroRetentionFields } from "../budget/provider-request";
import { ModelNotConfiguredError, ModelOutputError, type TokenUsage } from "./errors";
import { DEFAULT_TIMEOUT_MS, MIN_MAX_TOKENS, type MetaChatInput, type MetaChatResult } from "./meta";
import { normalizeProviderUsage } from "../usage";
import { usagePriceForProviderModel } from "../usage/prices";
import type { TextRoute } from "./access";
import { PRODUCT_SITE } from "@/lib/public-url";
import { localAuthorization, LOCAL_PROVIDER } from "./local-model";
import { getModelDescriptor, getProviderDescriptor, reasoningEffortFor } from "./catalog";

/** Shared OpenAI chat-completions adapter for providers with verified compatible routes. */
export async function openAiCompatibleChat(
  input: MetaChatInput,
  route: TextRoute,
  config: AppConfig,
): Promise<MetaChatResult> {
  const oneTokenKeyCheck = input.jsonSchema.name === "key_check" && input.maxTokens === 1;
  if (!Number.isInteger(input.maxTokens) || input.maxTokens < (oneTokenKeyCheck ? 1 : MIN_MAX_TOKENS)) {
    throw new RangeError("Output token budget is too small");
  }
  const descriptor = getProviderDescriptor(route.provider);
  const custom = route.provider === "custom" && Boolean(route.baseUrl && route.custom?.baseUrl === route.baseUrl);
  const local = route.provider === LOCAL_PROVIDER && Boolean(route.baseUrl && route.local?.baseUrl === route.baseUrl);
  const ownAddress = custom || local;
  if (!ownAddress && (!descriptor?.enabled || !descriptor.verified ||
    (descriptor.protocol !== "openai-compatible" && descriptor.protocol !== "openrouter-compatible"))) {
    throw new ModelNotConfiguredError();
  }
  const baseUrl = ownAddress ? route.baseUrl
    : route.provider === "meta" && !route.apiKey ? config.meta.baseUrl : descriptor?.baseUrl;
  if (!baseUrl) throw new ModelNotConfiguredError();
  const apiKey = route.provider === "meta" ? route.apiKey ?? config.meta.apiKey : route.apiKey;
  if (!apiKey) throw new ModelNotConfiguredError();

  const isOpenRouter = descriptor?.protocol === "openrouter-compatible";
  const isDeepSeek = route.provider === "deepseek";
  // DeepSeek Chat Completions documents JSON-object mode, while Mistral's
  // OpenAI-compatible endpoint documents Chat Completions and custom outputs.
  // The schema instruction lets DeepSeek follow the same app contract; the
  // calling service still validates the returned object. Checked Nov 21, 2026:
  // https://api-docs.deepseek.com/api/create-chat-completion/
  // https://docs.mistral.ai/inference/conversations/chat-completion
  const messages = isDeepSeek && !oneTokenKeyCheck ? [...input.messages, {
    role: "system" as const,
    content: `Return a valid JSON object matching this JSON Schema (${input.jsonSchema.name}): ${JSON.stringify(input.jsonSchema.schema)}`,
  }] : input.messages;
  const responseFormat = oneTokenKeyCheck ? undefined : isDeepSeek ? { type: "json_object" } : {
    type: "json_schema",
    json_schema: { name: input.jsonSchema.name, strict: true, schema: input.jsonSchema.schema },
  };
  const reasoningEffort = reasoningEffortFor(route.provider, input.model, input.maxTokens, input.reasoningEffort);
  const isPreset = isPresetModel(input.model);
  const body = {
    model: input.model,
    messages,
    max_tokens: input.maxTokens,
    ...(isOpenRouter
      // Without an effort the upstream picks its own: medium for gpt-oss, max
      // for Muse Ember, which can spend the whole output budget on reasoning.
      ? { reasoning: reasoningEffort === undefined ? { enabled: true } : { effort: reasoningEffort } }
      // A model outside the catalog may refuse the setting and with it the call.
      : !descriptor?.acceptsReasoningEffort || reasoningEffort === undefined ||
        !getModelDescriptor(descriptor.id, input.model)
        ? {} : { reasoning_effort: reasoningEffort }),
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    // OpenRouter routing is the person's own presets, never gloss's choice:
    // the request carries only require_parameters so providers honour the
    // structured output the app contract needs, and the privacy fields while
    // the person has zero data retention on. Only the unchecked-model
    // compatibility probe pins a single upstream (allow_fallbacks false) so
    // one answer proves the chosen model. A preset model gets NO provider
    // block at all: OpenRouter shallow-merges request fields over the
    // preset, so even require_parameters would wipe its routing
    // (https://openrouter.ai/docs/guides/features/presets#other-notes).
    // Whoever needs require_parameters sets it inside their own preset.
    ...(isOpenRouter && !isPreset ? {
      provider: {
        require_parameters: true,
        ...(route.singleUpstream ? { allow_fallbacks: false } : {}),
        ...zeroRetentionFields(),
      },
    } : {}),
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(local ? localAuthorization(apiKey) : { Authorization: `Bearer ${apiKey}` }),
  };
  if (isOpenRouter) {
    headers.Accept = "application/json";
    headers["HTTP-Referer"] = PRODUCT_SITE;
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
  catch { throw new ModelOutputError("envelope_not_json", null, response.latencyMs, undefined, route.provider); }
  const envelope = isRecord(json) ? json : {};
  const format = local ? "openai" : descriptor?.usageFormat;
  const usage = !format || format === "unknown" ? null : normalizeProviderUsage(format, envelope,
    usagePriceForProviderModel(route.provider, input.model)) as TokenUsage | null;
  const choices = Array.isArray(envelope.choices) ? envelope.choices : [];
  const choice = isRecord(choices[0]) ? choices[0] : {};
  // One token always ends at the limit, and a model that thinks first spends it
  // on thinking: the answered request is what proves the key.
  if (choice.finish_reason === "length" && !oneTokenKeyCheck) {
    throw new ModelOutputError("truncated", usage, response.latencyMs, undefined, route.provider);
  }
  const message = isRecord(choice.message) ? choice.message : {};
  const content = readContent(message.content);
  if (!content && !oneTokenKeyCheck) throw new ModelOutputError("empty_content", usage, response.latencyMs, undefined, route.provider);
  const servingProvider = isOpenRouter && typeof envelope.provider === "string" ? envelope.provider : undefined;
  return {
    content: content ?? "",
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
