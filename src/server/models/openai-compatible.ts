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
import { BUILTIN_PROVIDER } from "./builtin/catalog";
import { getProviderDescriptor } from "./catalog";
import { buildChatRequest, knownRefusals, rememberRefusals, settingsToDrop, type ChatSetting } from "./chat-request";
import { localProofreadPayload } from "./local-proofread-request";

/** Shared OpenAI chat-completions adapter for providers with verified compatible routes. */
export async function openAiCompatibleChat(
  input: MetaChatInput,
  route: TextRoute,
  config: AppConfig,
): Promise<MetaChatResult> {
  if (!Number.isInteger(input.maxTokens) || (!input.localProofread && input.maxTokens < MIN_MAX_TOKENS)) {
    throw new RangeError("Output token budget is too small");
  }
  const descriptor = getProviderDescriptor(route.provider);
  const custom = route.provider === "custom" && Boolean(route.baseUrl && route.custom?.baseUrl === route.baseUrl);
  const local = route.provider === LOCAL_PROVIDER && Boolean(route.baseUrl && route.local?.baseUrl === route.baseUrl);
  const builtin = route.provider === BUILTIN_PROVIDER && Boolean(route.baseUrl && route.apiKey);
  if (input.localProofread && !local && !builtin) throw new ModelNotConfiguredError();
  const ownAddress = custom || local || builtin;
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
  const isPreset = isPresetModel(input.model);
  const bodyWithout = (without: ReadonlySet<ChatSetting>) => input.localProofread
    ? JSON.stringify(localProofreadPayload(input.model, input.messages[1]?.content ?? ""))
    : JSON.stringify({
    ...buildChatRequest(route.provider, input, without),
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
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(local ? localAuthorization(apiKey) : { Authorization: `Bearer ${apiKey}` }),
  };
  if (isOpenRouter) {
    headers.Accept = "application/json";
    headers["HTTP-Referer"] = PRODUCT_SITE;
    headers["X-OpenRouter-Title"] = "gloss";
  }
  const refused = knownRefusals(route.provider, baseUrl, input.model);
  let repeated: ReadonlySet<ChatSetting> | null = null;
  const response = await sendProviderRequest(`${baseUrl}/chat/completions`, {
    method: "POST",
    redirect: "error",
    headers,
    body: bodyWithout(refused),
  }, {
    timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: input.signal, config,
    // One repeat, in the same reservation, without the setting the model refused.
    // The person's own server gets a second one: it may refuse without a name.
    repeatWith: (status, errorText) => {
      if (input.localProofread) return null;
      if (repeated && !custom) return null;
      repeated = settingsToDrop(route.provider, input.model, status, errorText, repeated ?? refused);
      return repeated && { body: bodyWithout(repeated), without: [...repeated] };
    },
  });
  if (repeated) rememberRefusals(route.provider, baseUrl, input.model, repeated);

  let json: unknown;
  try { json = JSON.parse(response.bodyText); }
  catch { throw new ModelOutputError("envelope_not_json", null, response.latencyMs, undefined, route.provider); }
  const envelope = isRecord(json) ? json : {};
  const format = local || builtin ? "openai" : descriptor?.usageFormat;
  const usage = !format || format === "unknown" ? null : normalizeProviderUsage(format, envelope,
    usagePriceForProviderModel(route.provider, input.model)) as TokenUsage | null;
  const choices = Array.isArray(envelope.choices) ? envelope.choices : [];
  const choice = isRecord(choices[0]) ? choices[0] : {};
  if (choice.finish_reason === "length" ||
    (input.localProofread && choice.finish_reason != null && choice.finish_reason !== "stop")) {
    throw new ModelOutputError("truncated", usage, response.latencyMs, undefined, route.provider);
  }
  const message = isRecord(choice.message) ? choice.message : {};
  if (input.localProofread && (message.reasoning || message.reasoning_content)) {
    throw new ModelOutputError("reasoning_content", usage, response.latencyMs, undefined, route.provider);
  }
  const content = readContent(message.content);
  if (!content) throw new ModelOutputError("empty_content", usage, response.latencyMs, undefined, route.provider);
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
