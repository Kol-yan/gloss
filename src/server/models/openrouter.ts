import type { AppConfig } from "../config";
import { ModelOutputError } from "./errors";
import { sendProviderRequest, zeroRetentionFields } from "../budget/provider-request";
import { type MetaChatInput, type MetaChatResult } from "./meta";
import { ASR_TIMEOUT_MS, type MetaTranscribeInput, type MetaTranscribeResult } from "./meta-asr";
import { PRODUCT_SITE } from "@/lib/public-url";
import { providerKey, type TextRoute } from "./access";
import { openAiCompatibleChat } from "./openai-compatible";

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

function headers(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${providerKey(apiKey)}`, Accept: "application/json",
    "HTTP-Referer": PRODUCT_SITE, "X-OpenRouter-Title": "gloss" };
}

export async function openRouterChat(
  input: MetaChatInput,
  route: TextRoute & { provider: "openrouter" },
  config: AppConfig,
): Promise<MetaChatResult> {
  return openAiCompatibleChat(input, route, config);
}

export async function openRouterTranscribe(
  input: MetaTranscribeInput,
  apiKey: string,
  config: AppConfig,
): Promise<MetaTranscribeResult> {
  const { bodyText, latencyMs } = await sendProviderRequest(`${BASE_URL}/audio/transcriptions`, {
    method: "POST",
    redirect: "error",
    headers: { ...headers(apiKey), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: input.model,
      input_audio: { data: Buffer.from(input.audio).toString("base64"), format: "wav" },
      ...(input.purpose === "practice" ? { language: "en" } : {}),
      provider: { data_collection: "deny", ...zeroRetentionFields() },
    }),
  }, { timeoutMs: ASR_TIMEOUT_MS, signal: input.signal, config });
  const json = parseEnvelope(bodyText, latencyMs);
  if (typeof json.text !== "string") throw new ModelOutputError("no_transcript", null, latencyMs);
  const usageDuration = record(json.usage).seconds;
  const duration = typeof usageDuration === "number" && Number.isFinite(usageDuration) && usageDuration >= 0
    ? usageDuration
    : json.duration;
  return { text: json.text.trim(), latencyMs,
    durationMs: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration * 1000 : null };
}
