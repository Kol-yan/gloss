// Groq documents this OpenAI-compatible multipart endpoint and its multilingual
// Whisper models: https://console.groq.com/docs/speech-to-text (read 2026-11-20).
// Mistral documents the same multipart shape at
// https://docs.mistral.ai/api/endpoint/audio/transcriptions (read 2026-12-07):
// POST /v1/audio/transcriptions with file and model fields, { text } back,
// and no response_format field. The option below exists only for that reuse.
import { sendProviderRequest } from "../budget/provider-request";
import type { AppConfig } from "../config";
import { ModelNotConfiguredError, ModelOutputError } from "./errors";
import { providerKey } from "./access";
import { ASR_TIMEOUT_MS, type MetaTranscribeInput, type MetaTranscribeResult } from "./meta-asr";

interface OpenAiCompatibleTranscribeOptions {
  apiKey: string;
  baseUrl: string;
  config: AppConfig;
  provider?: "groq" | "mistral";
  // Mistral lists no response_format: omit the field there. Groq keeps json.
  responseFormat?: "json" | null;
}

export async function openAiCompatibleTranscribe(
  input: MetaTranscribeInput,
  options: OpenAiCompatibleTranscribeOptions,
): Promise<MetaTranscribeResult> {
  if (!options.apiKey || !options.baseUrl) throw new ModelNotConfiguredError();
  const provider = options.provider ?? "groq";

  const form = new FormData();
  form.append("file", new Blob([input.audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "audio.wav");
  form.append("model", input.model);
  if (options.responseFormat !== null) form.append("response_format", "json");

  const { bodyText, latencyMs } = await sendProviderRequest(
    `${options.baseUrl}/audio/transcriptions`,
    {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${providerKey(options.apiKey, provider)}`,
        Accept: "application/json",
      },
      body: form,
    },
    { timeoutMs: ASR_TIMEOUT_MS, signal: input.signal, config: options.config },
  );

  let value: unknown;
  try {
    value = JSON.parse(bodyText);
  } catch {
    throw new ModelOutputError("envelope_not_json", null, latencyMs);
  }
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  if (typeof record.text !== "string") throw new ModelOutputError("no_transcript", null, latencyMs);
  return { text: record.text.trim(), durationMs: null, latencyMs };
}
