import type { Suggestion } from "@/shared/contracts";
import type { AiTask } from "@/shared/ai-settings";

export type ProviderPause = { retryAt: number; task: Exclude<AiTask, "answers">; fallbackConfigured: boolean };

// What the check button and its status line show.
//   idle         ready to check
//   pending      a cloud check is running
//   failed       the check did not complete (network or model problem; never the learner's fault)
//   unavailable  cloud checking is switched off; local checks still work
export type CheckStatus = "idle" | "pending" | "failed" | "unavailable";

// Result of a cloud check, already mapped from the API by whoever wires the editor.
//   ai_disabled                       -> "unavailable"
//   model_unavailable, network, parse -> "failed"
export type ProofreadOutcome =
  | { ok: true; suggestions: Suggestion[] }
  | { ok: false; reason: "unavailable" | "failed"; providerPause?: ProviderPause };

// Receives text already normalized with normalizeText. Suggestions in the
// outcome must be ranges into that same text.
export type CheckWithAi = (text: string, fresh?: boolean) => Promise<ProofreadOutcome>;

// In-browser rule checker. Returns suggestions with source "local".
export type CheckLocal = (text: string, dictionaryWords?: string[]) => Promise<Suggestion[]> | Suggestion[];

// A span of the normalized text, as UTF-16 indices.
export type SentenceRange = { start: number; end: number };

// Dictated speech, already mapped from the API by whoever wires the editor.
// `audio` is a RIFF/WAVE recording; `text` is ready to insert.
export type DictationOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: "unavailable" | "failed" | "key_rejected" };
export type Dictate = (audio: Blob, signal?: AbortSignal) => Promise<DictationOutcome>;
