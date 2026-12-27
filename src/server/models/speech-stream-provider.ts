import type { SpeechStreamAudioEncoding } from "@/shared/contracts";
import {
  consumeSpeechStreamDispatchClaim,
  type SpeechStreamDispatchClaim,
} from "../budget/speech-stream";

export type SpeechStreamProviderId = "meta" | "soniox" | "vercel" | "elevenlabs";
export type SpeechStreamFundingSource = "hosted" | "byok";

export interface SpeechStreamProviderSelection {
  provider: SpeechStreamProviderId;
  model: string;
  credential: string;
}

// Why a live session failed, when the provider said so.
export type SpeechFailureReason = "provider_key_rejected" | "no_credit" | "rate_limited" | "model_access";

// The HTTP status that names the same reason, so a live check and a recorded
// one end in the same words.
export const SPEECH_FAILURE_STATUS: Readonly<Record<SpeechFailureReason, number>> = Object.freeze({
  provider_key_rejected: 401, no_credit: 402, rate_limited: 429, model_access: 404,
});

export function speechFailureReason(status: unknown): SpeechFailureReason | undefined {
  if (status === 401) return "provider_key_rejected";
  if (status === 402) return "no_credit";
  if (status === 429) return "rate_limited";
  return status === 403 || status === 404 ? "model_access" : undefined;
}

export type SpeechStreamProviderEvent =
  | { type: "transcript"; transcript: string; final: boolean }
  | { type: "failure"; reason?: SpeechFailureReason }
  | { type: "closed"; code: number };

export interface SpeechStreamProviderConnection {
  extendCoverage(claim: SpeechStreamDispatchClaim): void;
  sendAudio(frame: Uint8Array): Promise<void>;
  endStream(): Promise<void>;
  close(): void;
}

export interface SpeechStreamProviderSocket extends EventTarget {
  readonly readyState: number;
  readonly bufferedAmount: number;
  addEventListener(type: string, callback: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type SpeechStreamProviderSocketFactory = (url: string, protocols?: string[]) => SpeechStreamProviderSocket;

export function isProviderKeyRejected(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const value = error as { status?: unknown; statusCode?: unknown };
  return value.status === 401 || value.status === 403 || value.statusCode === 401 || value.statusCode === 403;
}

export interface SpeechStreamProviderOpenInput {
  provider: SpeechStreamProviderId;
  model: string;
  fundingSource: SpeechStreamFundingSource;
  sessionId: string;
  learnerId: string;
  credential: string;
  audioEncoding: SpeechStreamAudioEncoding;
  initialClaim: SpeechStreamDispatchClaim;
  beforeAudioSend?(): void;
  onEvent(event: SpeechStreamProviderEvent): void;
}

export interface SpeechStreamProvider {
  open(
    input: SpeechStreamProviderOpenInput,
    options?: { createSocket?: SpeechStreamProviderSocketFactory; mock?: boolean },
  ): Promise<SpeechStreamProviderConnection>;
}

export function consumeProviderDispatchClaim(
  value: unknown,
  expected: Pick<SpeechStreamProviderOpenInput,
    "provider" | "model" | "fundingSource" | "sessionId" | "learnerId">,
): SpeechStreamDispatchClaim {
  const claim = consumeSpeechStreamDispatchClaim(value);
  if (!claim || claim.streamId !== expected.sessionId || claim.learnerId !== expected.learnerId ||
    claim.provider !== expected.provider || claim.model !== expected.model ||
    claim.fundingSource !== expected.fundingSource) {
    throw new Error("Speech stream dispatch claim is invalid or does not match the selected model");
  }
  return claim;
}
