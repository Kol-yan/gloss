// Soniox documents stt-async-v6 as a file-upload, transcription-job, and
// polling API: https://docs.soniox.com/stt/async/async-transcription (read 2026-11-20).
// Its model list and language guide include English and Russian:
// https://docs.soniox.com/stt/models and https://docs.soniox.com/stt/concepts/supported-languages.
// Soniox documents internal_error as retryable for REST and async jobs:
// https://docs.soniox.com/api-reference/errors (read 2026-11-20).
import { sendProviderRequest, markCurrentProviderFallbackEligible, recordFailedTranscription } from "../budget/provider-request";
import type { AppConfig } from "../config";
import {
  ModelHttpError,
  ModelNotConfiguredError,
  ModelOutputError,
  ModelQuotaError,
  ModelTimeoutError,
  ModelUnavailableError,
} from "./errors";
import { providerKey } from "./access";
import { ASR_TIMEOUT_MS, type MetaTranscribeInput, type MetaTranscribeResult } from "./meta-asr";

const BASE_URL = "https://api.soniox.com/v1";
const POLL_INTERVAL_MS = 250;
const CLEANUP_TIMEOUT_MS = 2_000;

interface SonioxTranscribeOptions {
  apiKey: string;
  config: AppConfig;
}

interface SonioxRecord {
  [key: string]: unknown;
}

export async function sonioxTranscribe(
  input: MetaTranscribeInput,
  options: SonioxTranscribeOptions,
): Promise<MetaTranscribeResult> {
  if (!options.apiKey) throw new ModelNotConfiguredError();
  const apiKey = providerKey(options.apiKey, "soniox");
  const startedAt = Date.now();
  const deadline = startedAt + ASR_TIMEOUT_MS;
  let fileId: string | undefined;
  let transcriptionId: string | undefined;
  let durationMs: number | null = null;
  let lastLatencyMs = 0;

  const headers = { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
  const remainingMs = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ModelTimeoutError("timeout", Date.now() - startedAt);
    return remaining;
  };

  try {
    const file = new FormData();
    file.append("file", new Blob([input.audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "audio.wav");
    const uploaded = await sendProviderRequest(`${BASE_URL}/files`, {
      method: "POST",
      redirect: "error",
      headers,
      body: file,
    }, { timeoutMs: remainingMs(), signal: input.signal, config: options.config, recordUsage: false });
    lastLatencyMs = uploaded.latencyMs;
    const uploadedRecord = parseRecord(uploaded.bodyText, uploaded.latencyMs);
    fileId = safeId(uploadedRecord.id);
    if (!fileId) throw new ModelOutputError("no_file_id", null, uploaded.latencyMs);

    const created = await sendProviderRequest(`${BASE_URL}/transcriptions`, {
      method: "POST",
      redirect: "error",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ model: input.model, file_id: fileId }),
    }, { timeoutMs: remainingMs(), signal: input.signal, config: options.config, recordUsage: false });
    lastLatencyMs = created.latencyMs;
    let transcription = parseRecord(created.bodyText, created.latencyMs);
    transcriptionId = safeId(transcription.id);
    if (!transcriptionId) throw new ModelOutputError("no_transcription_id", null, created.latencyMs);
    durationMs = milliseconds(transcription.audio_duration_ms);

    let status = typeof transcription.status === "string" ? transcription.status : "";
    let polls = 0;
    while (status === "queued" || status === "processing") {
      if (polls >= 100 || Date.now() >= deadline) {
        throw new ModelTimeoutError("timeout", Date.now() - startedAt);
      }
      await pause(POLL_INTERVAL_MS);
      const polled = await sendProviderRequest(`${BASE_URL}/transcriptions/${transcriptionId}`, {
        method: "GET",
        redirect: "error",
        headers,
      }, { timeoutMs: remainingMs(), signal: input.signal, config: options.config, recordUsage: false });
      lastLatencyMs = polled.latencyMs;
      transcription = parseRecord(polled.bodyText, polled.latencyMs);
      status = typeof transcription.status === "string" ? transcription.status : "";
      durationMs = milliseconds(transcription.audio_duration_ms) ?? durationMs;
      polls += 1;
    }

    if (status === "error" || status === "failed") {
      throw transcriptionFailure(transcription, lastLatencyMs);
    }
    if (status !== "completed") throw new ModelOutputError("invalid_transcription_status", null, lastLatencyMs);

    const transcript = await sendProviderRequest(`${BASE_URL}/transcriptions/${transcriptionId}/transcript`, {
      method: "GET",
      redirect: "error",
      headers,
    }, { timeoutMs: remainingMs(), signal: input.signal, config: options.config });
    lastLatencyMs = transcript.latencyMs;
    const transcriptRecord = parseRecord(transcript.bodyText, transcript.latencyMs);
    if (typeof transcriptRecord.text !== "string") {
      throw new ModelOutputError("no_transcript", null, transcript.latencyMs);
    }
    return { text: transcriptRecord.text.trim(), durationMs, latencyMs: Date.now() - startedAt };
  } catch (error) {
    recordFailedTranscription();
    throw error;
  } finally {
    if (transcriptionId) {
      await cleanup(`${BASE_URL}/transcriptions/${transcriptionId}`, apiKey, options.config);
    }
    if (fileId) await cleanup(`${BASE_URL}/files/${fileId}`, apiKey, options.config);
  }
}

function transcriptionFailure(record: SonioxRecord, latencyMs: number): Error {
  const code = typeof record.error_type === "string" ? record.error_type : "transcription_failed";
  if (["organization_balance_exhausted", "organization_monthly_budget_exhausted",
    "project_monthly_budget_exhausted", "limit_exceeded"].includes(code)) {
    const status = code === "limit_exceeded" ? 429 : 402;
    const error = new ModelQuotaError("soniox", code, status, latencyMs);
    markCurrentProviderFallbackEligible(error);
    return error;
  }
  if (["model_not_available", "service_unavailable", "internal_error"].includes(code)) {
    const status = code === "model_not_available" ? 404 : code === "internal_error" ? 500 : 503;
    const error = new ModelUnavailableError("soniox", code, status, latencyMs);
    markCurrentProviderFallbackEligible(error);
    return error;
  }
  return new ModelHttpError(502, latencyMs);
}

async function cleanup(url: string, apiKey: string, config: AppConfig): Promise<void> {
  try {
    await sendProviderRequest(url, {
      method: "DELETE",
      redirect: "error",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    }, { timeoutMs: CLEANUP_TIMEOUT_MS, config, recordUsage: false });
  } catch {
    // Cleanup is best-effort and never replaces the transcription outcome.
  }
}

function parseRecord(bodyText: string, latencyMs: number): SonioxRecord {
  try {
    const value: unknown = JSON.parse(bodyText);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as SonioxRecord;
  } catch {
    throw new ModelOutputError("envelope_not_json", null, latencyMs);
  }
  throw new ModelOutputError("envelope_not_object", null, latencyMs);
}

function safeId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value) ? value : undefined;
}

function milliseconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
