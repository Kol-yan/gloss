// The voice answer lives inside the answer field: a microphone in its corner,
// the spoken words land in the field as text, and the learner checks the
// answer like any typed one. There is no "confirm the transcript" step.
import { speechKeyCopy, type KeySource } from "@/shared/provider-key-copy";
import type { TranscribeResult, VoiceErrorReason } from "./types";

export type VoiceFieldState =
  | { kind: "idle" }
  // Waiting for the browser's microphone prompt.
  | { kind: "starting" }
  | { kind: "recording"; elapsedMs: number }
  // The recording is being turned into text.
  | { kind: "processing" }
  | { kind: "error"; reason: VoiceErrorReason };

export type VoiceFieldEvent =
  | { type: "press" }
  | { type: "started" }
  | { type: "failed-to-start"; reason: Extract<VoiceErrorReason, "mic_blocked" | "no_microphone" | "unsupported"> }
  | { type: "tick"; elapsedMs: number }
  | { type: "stop" }
  | { type: "transcribed"; result: TranscribeResult | { ok: true; text: "" } }
  | { type: "cancel" };

export const VOICE_ANSWER_MAX_CHARS = 600;

export interface VoiceFieldStep {
  state: VoiceFieldState;
  // Text to add to the field now, if any.
  insert?: string;
}

// One press starts, the next press stops and sends. Every state is a pure
// function of the one before and the event.
export function voiceFieldStep(state: VoiceFieldState, event: VoiceFieldEvent): VoiceFieldStep {
  switch (event.type) {
    case "press":
      if (state.kind === "idle" || state.kind === "error") return { state: { kind: "starting" } };
      if (state.kind === "recording") return { state: { kind: "processing" } };
      return { state };
    case "started":
      return state.kind === "starting" ? { state: { kind: "recording", elapsedMs: 0 } } : { state };
    case "failed-to-start":
      return state.kind === "starting" ? { state: { kind: "error", reason: event.reason } } : { state };
    case "tick":
      return state.kind === "recording" ? { state: { kind: "recording", elapsedMs: event.elapsedMs } } : { state };
    case "stop":
      return state.kind === "recording" ? { state: { kind: "processing" } } : { state };
    case "transcribed": {
      if (state.kind !== "processing") return { state };
      const { result } = event;
      if (!result.ok) {
        const reason: VoiceErrorReason = result.reason === "failed" ? "transcribe_failed" : result.reason;
        return { state: { kind: "error", reason } };
      }
      const text = result.text.trim();
      if (text === "") return { state: { kind: "error", reason: "nothing_recorded" } };
      return { state: { kind: "idle" }, insert: text };
    }
    case "cancel":
      return { state: { kind: "idle" } };
  }
}

// Spoken words go after what is already in the field, separated by one space.
export function mergeSpoken(current: string, spoken: string): string {
  const base = current.trimEnd();
  const joined = base ? `${base} ${spoken.trim()}` : spoken.trim();
  return joined.slice(0, VOICE_ANSWER_MAX_CHARS);
}

export const isVoiceBusy = (state: VoiceFieldState): boolean =>
  state.kind === "starting" || state.kind === "recording" || state.kind === "processing";

// One short line for each reason; none of them blames the learner.
export const VOICE_FIELD_ERRORS: Record<VoiceErrorReason, string> = {
  mic_blocked: "Allow the microphone in your browser, or type your answer.",
  no_microphone: "No microphone found. Type your answer instead.",
  unsupported: "This browser can't record. Type your answer instead.",
  nothing_recorded: "We didn't catch that. Try again, or type.",
  transcribe_failed: "We couldn't turn that into text. Try again, or type.",
  limit_reached: "Today's speaking time is used up. Type your answer instead.",
  service_off: "Speech is paused today. Type your answer instead.",
  provider_key_missing: speechKeyCopy("provider_key_missing").short,
  model_not_selected: "This server has no speech model. Type your answer instead.",
  provider_key_rejected: speechKeyCopy("provider_key_rejected").short,
};

/** The same line, for a learner whose keys are managed in the Mac app. */
export function voiceFieldError(reason: VoiceErrorReason, keySource?: KeySource): string {
  if (keySource !== "server") return VOICE_FIELD_ERRORS[reason];
  if (reason === "provider_key_missing" || reason === "provider_key_rejected") return speechKeyCopy(reason, keySource).short;
  return reason === "model_not_selected" ? "Choose a speech model in the gloss app, or type." : VOICE_FIELD_ERRORS[reason];
}

export const VOICE_SETUP_REASONS: ReadonlySet<VoiceErrorReason> = new Set([
  "provider_key_missing", "model_not_selected", "provider_key_rejected",
]);
