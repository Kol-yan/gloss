// Google documents transcription as a generateContent request with the audio
// inside it, and joins the parts of the answer with spaces:
// https://aistudio.google.com/docs/transcribe (generateContent tab) and
// https://aistudio.google.com/docs/file-input-methods (read 2026-12-28).
import { sendProviderRequest } from "../budget/provider-request";
import type { AppConfig } from "../config";
import { providerKey } from "./access";
import { speechAddress } from "./catalog";
import { ModelNotConfiguredError, ModelOutputError } from "./errors";
import { ASR_TIMEOUT_MS, type MetaTranscribeInput, type MetaTranscribeResult } from "./meta-asr";

const PROVIDER = "gemini-compatible";

export async function geminiTranscribe(
  input: MetaTranscribeInput,
  options: { apiKey: string; config: AppConfig },
): Promise<MetaTranscribeResult> {
  const url = speechAddress(PROVIDER, input.model);
  if (!options.apiKey || !url) throw new ModelNotConfiguredError();
  const { bodyText, latencyMs } = await sendProviderRequest(url, {
    method: "POST",
    redirect: "error",
    headers: { "x-goog-api-key": providerKey(options.apiKey, PROVIDER), "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ inlineData: { mimeType: "audio/wav", data: Buffer.from(input.audio).toString("base64") } }] }],
    }),
  }, { timeoutMs: ASR_TIMEOUT_MS, signal: input.signal, config: options.config });

  let value: unknown;
  try {
    value = JSON.parse(bodyText);
  } catch {
    throw new ModelOutputError("envelope_not_json", null, latencyMs);
  }
  const candidate = record(list(record(value).candidates)[0]);
  const text = list(record(candidate.content).parts)
    .map((part) => record(part).text)
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim()).filter(Boolean).join(" ");
  // Silence ends normally with no text. Anything else without text is a refusal.
  if (!text && candidate.finishReason !== "STOP") throw new ModelOutputError("no_transcript", null, latencyMs);
  return { text, durationMs: null, latencyMs };
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}
