import type { Evaluation } from "@/features/practice/types";

// Why a voice attempt could not continue. None of these is the learner's fault.
export type VoiceErrorReason =
  | "mic_blocked"
  | "no_microphone"
  | "unsupported"
  | "nothing_recorded"
  | "transcribe_failed"
  // Today's speaking time is used up.
  | "limit_reached"
  // Speech-to-text is switched off or paused for today.
  | "service_off"
  // Model setup is incomplete: the learner must act in Settings. Mirrors the
  // canonical setup codes from shared/contracts (never a provider message).
  | "provider_key_missing"
  | "model_not_selected"
  | "provider_key_rejected";

export type VoiceView =
  | { kind: "idle" }
  // Waiting for the browser's microphone permission prompt.
  | { kind: "starting" }
  | { kind: "recording"; elapsedMs: number }
  // Audio is being converted and turned into text.
  | { kind: "processing" }
  // The learner reads and may edit the transcript before anything is scored.
  // `typed` marks an answer the learner writes instead of recording it.
  | { kind: "confirm"; transcript: string; typed?: boolean }
  | { kind: "checking"; transcript: string }
  | { kind: "feedback"; transcript: string; evaluation: Evaluation }
  | { kind: "error"; reason: VoiceErrorReason; lastTranscript?: string };

export type TranscribeResult =
  | { ok: true; text: string }
  | { ok: false; reason: "failed" | "limit_reached" | "service_off" | "provider_key_missing" | "model_not_selected" | "provider_key_rejected" };

// Maps a server failure code to the voice setup reason, if it is one that the
// learner fixes in Settings. Returns undefined for all other failures so the
// caller falls back to its generic copy. Never carries provider text.
export function setupVoiceReason(code: string): Extract<TranscribeResult, { ok: false }>["reason"] | undefined {
  if (code === "provider_key_missing" || code === "model_not_selected" || code === "provider_key_rejected") return code;
  return undefined;
}

// Sends a WAV recording for one attempt to speech-to-text. Must resolve with
// { ok: false } on failure and stop work when the signal aborts. Empty text
// means nothing was heard.
export type Transcribe = (wav: Blob, attemptId: string, signal: AbortSignal) => Promise<TranscribeResult>;

export const MAX_RECORDING_MS = 60_000;
// Anything shorter than this is treated as "nothing recorded".
export const MIN_RECORDING_MS = 700;
