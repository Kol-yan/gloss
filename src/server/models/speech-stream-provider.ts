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

export type SpeechStreamProviderEvent =
  | { type: "transcript"; transcript: string; final: boolean }
  | { type: "failure"; reason?: "provider_key_rejected" }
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
