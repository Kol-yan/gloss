import type { SpeechStreamAudioEncoding } from "@/shared/contracts";
import type { SpeechStreamDispatchClaim } from "../budget/speech-stream";

export type SpeechStreamProviderEvent =
  | { type: "transcript"; transcript: string; final: boolean }
  | { type: "failure" }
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

export type SpeechStreamProviderSocketFactory = (url: string) => SpeechStreamProviderSocket;

export interface SpeechStreamProviderOpenInput {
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
