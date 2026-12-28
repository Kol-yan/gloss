// Vercel documents a provider-specific JSON transcription endpoint (not
// /audio/transcriptions): https://vercel.com/docs/ai-gateway/modalities/speech-to-text
// and https://vercel.com/ai-gateway/models/microsoft/mai-transcribe-2.5 (read 2026-12-28).
import { sendProviderRequest } from "../budget/provider-request";
import type { AppConfig } from "../config";
import { ModelNotConfiguredError, ModelOutputError } from "./errors";
import { providerKey } from "./access";
import { ASR_TIMEOUT_MS, type MetaTranscribeInput, type MetaTranscribeResult } from "./meta-asr";

const TRANSCRIPTION_URL = "https://ai-gateway.vercel.sh/v4/ai/transcription-model";

interface VercelTranscribeOptions {
  apiKey: string;
  config: AppConfig;
}

export async function vercelTranscribe(
  input: MetaTranscribeInput,
  options: VercelTranscribeOptions,
): Promise<MetaTranscribeResult> {
  if (!options.apiKey) throw new ModelNotConfiguredError();
  const { bodyText, latencyMs } = await sendProviderRequest(
    TRANSCRIPTION_URL,
    {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${providerKey(options.apiKey, "vercel")}`,
        "ai-gateway-protocol-version": "0.0.1",
        "ai-transcription-model-specification-version": "4",
        "ai-model-id": input.model,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        audio: Buffer.from(input.audio).toString("base64"),
        mediaType: "audio/wav",
      }),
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
  const duration = record.durationInSeconds;
  return {
    text: record.text.trim(),
    durationMs: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration * 1000 : null,
    latencyMs,
  };
}
