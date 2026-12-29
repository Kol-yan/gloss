// Adapter for the Meta batch speech-to-text API: POST {base}/asr/transcribe
// with multipart/form-data holding a JSON `request` part and an `audio` part
// (RIFF/WAVE, mono, 16-bit PCM, 16 or 24 kHz). One call, no retries. The audio
// stays in memory: it is never written to disk or logged.
import { getConfig, type AppConfig } from "../config";
import { sendProviderRequest } from "../budget/provider-request";
import { ModelNotConfiguredError, ModelOutputError } from "./errors";

export const ASR_TIMEOUT_MS = 30_000;

// Why the person speaks. A dictation may be in any language, so gloss names none
// and the model finds it. A practice answer is English, so a provider that takes
// a language is told so. Every caller says which it is; there is no default. Live
// speech names no language for either (see the *-realtime-asr files).
export type SpeechPurpose = "dictation" | "practice";

export interface MetaTranscribeInput {
  model: string;
  // A complete WAV file.
  audio: Uint8Array;
  purpose: SpeechPurpose;
  signal?: AbortSignal;
}

export interface MetaTranscribeResult {
  // The complete transcript. Empty when nothing was heard.
  text: string;
  // Duration the provider measured, when it reports one.
  durationMs: number | null;
  latencyMs: number;
}

export interface MetaTranscribeOptions {
  config?: AppConfig;
  timeoutMs?: number;
  apiKey?: string;
  baseUrl?: string;
}

export async function metaTranscribe(
  input: MetaTranscribeInput,
  options: MetaTranscribeOptions = {},
): Promise<MetaTranscribeResult> {
  const config = options.config ?? getConfig();
  const apiKey = options.apiKey ?? config.meta.apiKey;
  const baseUrl = options.baseUrl ?? config.meta.baseUrl;
  if (!apiKey) throw new ModelNotConfiguredError();
  // PUSH_TO_TALK returns the whole transcript in `transcript`. The language
  // bias is a hint for English in practice; it does not force the language.
  const settings = {
    mode: "PUSH_TO_TALK",
    model: input.model,
    audioEncoding: "WAV",
    ...(input.purpose === "practice" ? { languageBias: ["English"] } : {}),
  };
  const form = new FormData();
  form.append("request", new Blob([JSON.stringify(settings)], { type: "application/json" }));
  form.append(
    "audio",
    new Blob([input.audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }),
    "audio.wav",
  );

  // No Content-Type header: fetch adds the multipart boundary itself.
  const { bodyText, latencyMs } = await sendProviderRequest(
    `${baseUrl}/asr/transcribe`,
    {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      body: form,
    },
    { timeoutMs: options.timeoutMs ?? ASR_TIMEOUT_MS, signal: input.signal, config },
  );

  let json: unknown;
  try {
    json = JSON.parse(bodyText);
  } catch {
    throw new ModelOutputError("envelope_not_json", null, latencyMs);
  }
  const record = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
  if (typeof record.transcript !== "string") {
    throw new ModelOutputError("no_transcript", null, latencyMs);
  }

  const duration = record.audioDurationMs;
  return {
    text: record.transcript.trim(),
    durationMs: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration : null,
    latencyMs,
  };
}
