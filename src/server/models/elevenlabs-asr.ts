// ElevenLabs documents a multipart batch transcription endpoint:
// POST https://api.elevenlabs.io/v1/speech-to-text with `file` and
// `model_id` fields, authenticated with an `xi-api-key` header:
// https://elevenlabs.io/docs/api-reference/speech-to-text/convert (read 2026-11-24).
// Pricing (read 2026-11-24): Scribe v3 batch costs $0.20 per audio hour,
// billed per second: https://elevenlabs.io/pricing/api
import { sendProviderRequest, markCurrentProviderFallbackEligible } from "../budget/provider-request";
import type { AppConfig } from "../config";
import {
  ModelNotConfiguredError,
  ModelOutputError,
  ModelQuotaError,
  ModelUnavailableError,
} from "./errors";
import { providerKey } from "./access";
import { ASR_TIMEOUT_MS, type MetaTranscribeInput, type MetaTranscribeResult } from "./meta-asr";

export const ELEVENLABS_BATCH_MODEL = "scribe_v3";
const TRANSCRIPTION_URL = "https://api.elevenlabs.io/v1/speech-to-text";

interface ElevenLabsTranscribeOptions {
  apiKey: string;
  config: AppConfig;
}

export async function elevenLabsTranscribe(
  input: MetaTranscribeInput,
  options: ElevenLabsTranscribeOptions,
): Promise<MetaTranscribeResult> {
  if (!options.apiKey) throw new ModelNotConfiguredError();
  const apiKey = providerKey(options.apiKey, "elevenlabs");

  const form = new FormData();
  form.append("model_id", input.model);
  form.append("file", new Blob([input.audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "audio.wav");

  // No Content-Type header: fetch adds the multipart boundary itself.
  const { bodyText, latencyMs } = await sendProviderRequest(
    TRANSCRIPTION_URL,
    {
      method: "POST",
      redirect: "error",
      headers: { "xi-api-key": apiKey, Accept: "application/json" },
      body: form,
    },
    { timeoutMs: ASR_TIMEOUT_MS, signal: input.signal, config: options.config },
  ).catch((error: unknown) => {
    throw mapTranscriptionFailure(error, latencyOf(error));
  });

  let value: unknown;
  try {
    value = JSON.parse(bodyText);
  } catch {
    throw new ModelOutputError("envelope_not_json", null, latencyMs);
  }
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (typeof record.text !== "string") throw new ModelOutputError("no_transcript", null, latencyMs);
  const duration = record.audio_duration_secs;
  return {
    text: record.text.trim(),
    durationMs: typeof duration === "number" && Number.isFinite(duration) && duration >= 0
      ? duration * 1000
      : null,
    latencyMs,
  };
}

function latencyOf(error: unknown): number {
  return typeof error === "object" && error !== null && typeof (error as { latencyMs?: unknown }).latencyMs === "number"
    ? (error as { latencyMs: number }).latencyMs
    : 0;
}

// ElevenLabs reports quota and capacity with HTTP status codes, so only the
// statuses that change routing or the learner-visible message are remapped
// here; the budget layer already classifies the rest.
function mapTranscriptionFailure(error: unknown, latencyMs: number): Error {
  const status = typeof error === "object" && error !== null
    ? (error as { status?: unknown; statusCode?: unknown }).status ??
      (error as { statusCode?: unknown }).statusCode
    : undefined;
  if (status === 402 || status === 429) {
    const quota = new ModelQuotaError("elevenlabs", status === 402 ? "quota_exceeded" : "rate_limited",
      Number(status), latencyMs);
    markCurrentProviderFallbackEligible(quota);
    return quota;
  }
  if (status === 503 || status === 529) {
    const unavailable = new ModelUnavailableError("elevenlabs", "service_unavailable", Number(status), latencyMs);
    markCurrentProviderFallbackEligible(unavailable);
    return unavailable;
  }
  return error instanceof Error ? error : new Error("ElevenLabs transcription failed");
}
