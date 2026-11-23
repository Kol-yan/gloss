import { createGateway } from "@ai-sdk/gateway";
import { NoTranscriptGeneratedError, experimental_streamTranscribe as streamTranscribe } from "ai";
import type { SpeechStreamAudioEncoding } from "@/shared/contracts";
import type { SpeechStreamDispatchClaim } from "../budget/speech-stream";
import {
  consumeProviderDispatchClaim,
  isProviderKeyRejected,
  type SpeechStreamProvider,
  type SpeechStreamProviderConnection,
  type SpeechStreamProviderOpenInput,
  type SpeechStreamProviderSocketFactory,
} from "./speech-stream-provider";

// Model protocol checked 2026-11-21: https://vercel.com/ai-gateway/models/microsoft/mai-transcribe-2-streaming
// Server streaming API checked 2026-11-21: https://ai-sdk.dev/docs/reference/ai-sdk-core/stream-transcribe
export const VERCEL_REALTIME_MODEL = "microsoft/mai-transcribe-2-streaming";
const START_TIMEOUT_MS = 8_000;
const MAX_TRANSCRIPT_BYTES = 256 * 1024;

export async function openVercelRealtimeSession(
  input: SpeechStreamProviderOpenInput,
  options: { createSocket?: SpeechStreamProviderSocketFactory } = {},
): Promise<SpeechStreamProviderConnection> {
  const selection = {
    provider: "vercel",
    model: VERCEL_REALTIME_MODEL,
    fundingSource: "byok",
    sessionId: input.sessionId,
    learnerId: input.learnerId,
  } as const;
  const initialClaim = consumeProviderDispatchClaim(input.initialClaim, selection);
  if (input.provider !== selection.provider || input.model !== selection.model ||
    input.fundingSource !== selection.fundingSource || !input.credential || !input.sessionId) {
    throw new Error("Vercel realtime configuration is incomplete");
  }

  const resampler = input.audioEncoding === "PCM_16KHZ" ? new Pcm16KhzTo24KhzResampler() : null;
  const audioPipe = new TransformStream<Uint8Array, Uint8Array>();
  const audioWriter = audioPipe.writable.getWriter();
  const abortController = new AbortController();
  const createSocket = options.createSocket ?? createNodeWebSocket;
  let socketObserved = false;
  let socketOpenSettled = false;
  let resolveSocketOpen!: () => void;
  let rejectSocketOpen!: (error: Error) => void;
  const socketOpened = new Promise<void>((resolve, reject) => {
    resolveSocketOpen = resolve;
    rejectSocketOpen = reject;
  });
  const observedWebSocket = function ObservedGatewayWebSocket(url: string | URL, protocols?: string[]) {
    const socket = createSocket(String(url), protocols);
    if (!socketObserved) {
      socketObserved = true;
      socket.addEventListener("open", () => {
        if (socketOpenSettled) return;
        socketOpenSettled = true;
        clearTimeout(startTimeout);
        resolveSocketOpen();
      }, { once: true });
      socket.addEventListener("error", (event) => {
        if (socketOpenSettled) return;
        socketOpenSettled = true;
        clearTimeout(startTimeout);
        rejectSocketOpen(isProviderKeyRejected(event)
          ? event as unknown as Error
          : new Error("Vercel AI Gateway connection failed"));
      }, { once: true });
      socket.addEventListener("close", () => {
        if (socketOpenSettled) return;
        socketOpenSettled = true;
        clearTimeout(startTimeout);
        rejectSocketOpen(new Error("Vercel AI Gateway connection closed before ready"));
      }, { once: true });
    }
    return socket;
  } as unknown as NonNullable<Parameters<typeof createGateway>[0]>["webSocket"];
  const startTimeout = setTimeout(() => {
    if (socketOpenSettled) return;
    socketOpenSettled = true;
    rejectSocketOpen(new Error("Vercel AI Gateway transcription stream timed out"));
    abortController.abort();
  }, START_TIMEOUT_MS);
  startTimeout.unref?.();
  const gateway = createGateway({
    apiKey: input.credential,
    webSocket: observedWebSocket,
  });
  const result = streamTranscribe({
    model: gateway.transcription(VERCEL_REALTIME_MODEL),
    audio: audioPipe.readable,
    inputAudioFormat: { type: "audio/pcm", rate: 24_000 },
    abortSignal: abortController.signal,
  });

  const claims = [initialClaim];
  const sourceBytesPerSecond = input.audioEncoding === "PCM_16KHZ" ? 32_000 : 48_000;
  let sourceAudioBytes = 0;
  const completedSegments: Array<{ id?: string; text: string }> = [];
  const partialSegments: Array<{ id?: string; text: string }> = [];
  let anonymousDeltaIndex: number | null = null;
  let inputEnded = false;
  let closed = false;
  let sendQueue: Promise<void> = Promise.resolve();

  const consume = async (): Promise<void> => {
    try {
      for await (const part of result.fullStream) {
        if (closed) break;
        if (part.type === "transcript-delta") {
          appendTranscriptDelta(part.id, part.delta);
          sendCumulative();
        } else if (part.type === "transcript-partial") {
          upsertPartialSegment(part.id, part.text);
          sendCumulative();
        } else if (part.type === "transcript-final") {
          upsertCompletedSegment(part.id, part.text);
          removePartialSegment(part.id);
          sendCumulative();
        } else if (part.type === "error") {
          if (NoTranscriptGeneratedError.isInstance(part.error)) {
            // The SDK reports a clean, empty transcription as this error when
            // the provider finishes without recognizing speech.
            finishWithoutTranscript();
            break;
          }
          input.onEvent({
            type: "failure",
            ...(isProviderKeyRejected(part.error) ? { reason: "provider_key_rejected" as const } : {}),
          });
          abortController.abort();
          break;
        }
      }
      if (closed) return;
      sendTranscript(await result.text, true);
      closed = true;
      input.onEvent({ type: "closed", code: 1000 });
    } catch (error) {
      if (!closed) {
        if (NoTranscriptGeneratedError.isInstance(error)) {
          finishWithoutTranscript();
        } else {
          input.onEvent({
            type: "failure",
            ...(isProviderKeyRejected(error) ? { reason: "provider_key_rejected" as const } : {}),
          });
          input.onEvent({ type: "closed", code: 1011 });
        }
      }
    }
  };
  void consume();

  try {
    await socketOpened;
  } catch (error) {
    closed = true;
    abortController.abort();
    try { await audioWriter.abort(); } catch { /* Startup is already failing. */ }
    throw error;
  }

  function appendTranscriptDelta(id: string | undefined, delta: string): void {
    if (id) {
      anonymousDeltaIndex = null;
      const index = completedSegments.findIndex((segment) => segment.id === id);
      if (index >= 0) completedSegments[index]!.text += delta;
      else completedSegments.push({ id, text: delta });
    } else if (anonymousDeltaIndex === null) {
      completedSegments.push({ text: delta });
      anonymousDeltaIndex = completedSegments.length - 1;
    } else {
      completedSegments[anonymousDeltaIndex]!.text += delta;
    }
    removePartialSegment(id);
  }

  function upsertPartialSegment(id: string | undefined, text: string): void {
    const index = id
      ? partialSegments.findIndex((segment) => segment.id === id)
      : partialSegments.findIndex((segment) => segment.id === undefined);
    if (index >= 0) partialSegments[index]!.text = text;
    else partialSegments.push(id ? { id, text } : { text });
  }

  function upsertCompletedSegment(id: string | undefined, text: string): void {
    if (id) {
      const index = completedSegments.findIndex((segment) => segment.id === id);
      if (index >= 0) completedSegments[index]!.text = text;
      else if (anonymousDeltaIndex !== null) {
        completedSegments[anonymousDeltaIndex] = { id, text };
        anonymousDeltaIndex = null;
      } else completedSegments.push({ id, text });
      return;
    }

    if (anonymousDeltaIndex !== null) {
      completedSegments[anonymousDeltaIndex]!.text = text;
      anonymousDeltaIndex = null;
    } else {
      completedSegments.push({ text });
    }
  }

  function removePartialSegment(id: string | undefined): void {
    const index = id
      ? partialSegments.findIndex((segment) => segment.id === id)
      : partialSegments.findIndex((segment) => segment.id === undefined);
    if (index >= 0) partialSegments.splice(index, 1);
  }

  function sendCumulative(): void {
    const segments = completedSegments.map((segment) => {
      if (!segment.id) return segment.text;
      return partialSegments.find((partial) => partial.id === segment.id)?.text ?? segment.text;
    });
    for (const partial of partialSegments) {
      if (!partial.id || !completedSegments.some((segment) => segment.id === partial.id)) {
        segments.push(partial.text);
      }
    }
    sendTranscript(segments.reduce(joinTranscriptText, ""), false);
  }

  function sendTranscript(transcript: string, final: boolean): void {
    if (Buffer.byteLength(transcript, "utf8") > MAX_TRANSCRIPT_BYTES) {
      input.onEvent({ type: "failure" });
      abortController.abort();
      return;
    }
    input.onEvent({ type: "transcript", transcript, final });
  }

  function finishWithoutTranscript(): void {
    sendTranscript("", true);
    closed = true;
    input.onEvent({ type: "closed", code: 1000 });
  }

  return {
    extendCoverage(claim) {
      claims.push(consumeProviderDispatchClaim(claim, selection));
    },
    sendAudio(frame) {
      const operation = sendQueue.then(async () => {
        if (closed || inputEnded || frame.byteLength === 0 || frame.byteLength % 2 !== 0) {
          throw new Error("Vercel transcription audio frame is unavailable");
        }
        const coveredBytes = claims.reduce((sum, claim) => sum + claim.audioSeconds * sourceBytesPerSecond, 0);
        if (sourceAudioBytes + frame.byteLength > coveredBytes) {
          throw new Error("Vercel transcription audio exceeds its budget reservation");
        }
        input.beforeAudioSend?.();
        const bytes = resampler ? resampler.push(frame) : frame.slice();
        if (bytes.byteLength) await audioWriter.write(bytes);
        sourceAudioBytes += frame.byteLength;
      });
      sendQueue = operation.catch(() => undefined);
      return operation;
    },
    async endStream() {
      if (closed || inputEnded) return;
      inputEnded = true;
      await sendQueue;
      const tail = resampler?.finish();
      if (tail?.byteLength) await audioWriter.write(tail);
      await audioWriter.close();
    },
    close() {
      if (closed) return;
      closed = true;
      abortController.abort();
      void audioWriter.abort().catch(() => undefined);
    },
  };
}

function joinTranscriptText(left: string, right: string): string {
  if (!left) return right;
  if (!right) return left;
  return /\s$/u.test(left) || /^\s/u.test(right) ? `${left}${right}` : `${left} ${right}`;
}

export const vercelRealtimeSpeechProvider: SpeechStreamProvider = {
  open(input, options) {
    return openVercelRealtimeSession(input, options);
  },
};

class Pcm16KhzTo24KhzResampler {
  private inputSamples = 0;
  private nextOutputPosition = 0;
  private previousSample: number | undefined;

  push(frame: Uint8Array): Uint8Array {
    if (frame.byteLength % 2 !== 0) throw new Error("PCM16 frame must contain complete samples");
    const values = new Int16Array(frame.byteLength / 2);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    for (let index = 0; index < values.length; index += 1) values[index] = view.getInt16(index * 2, true);

    const hasPrevious = this.previousSample !== undefined;
    const samples = new Int16Array(values.length + (hasPrevious ? 1 : 0));
    if (hasPrevious) samples[0] = this.previousSample!;
    samples.set(values, hasPrevious ? 1 : 0);
    const globalStart = this.inputSamples - (hasPrevious ? 1 : 0);
    const latestPosition = this.inputSamples + values.length - 1;
    const output: number[] = [];
    while (Math.floor(this.nextOutputPosition) < latestPosition) {
      const leftPosition = Math.floor(this.nextOutputPosition);
      const left = samples[leftPosition - globalStart]!;
      const right = samples[leftPosition + 1 - globalStart]!;
      const fraction = this.nextOutputPosition - leftPosition;
      output.push(clampPcm16(left + (right - left) * fraction));
      this.nextOutputPosition += 2 / 3;
    }

    this.inputSamples += values.length;
    if (values.length) this.previousSample = values[values.length - 1];
    return encodePcm16(output);
  }

  finish(): Uint8Array {
    if (this.previousSample === undefined) return new Uint8Array();
    const output: number[] = [];
    while (this.nextOutputPosition < this.inputSamples) {
      output.push(this.previousSample);
      this.nextOutputPosition += 2 / 3;
    }
    return encodePcm16(output);
  }
}

function createNodeWebSocket(url: string, protocols?: string[]) {
  if (typeof WebSocket === "undefined") throw new Error("WebSocket is unavailable in this runtime");
  return new WebSocket(url, protocols);
}

function encodePcm16(samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

function clampPcm16(value: number): number {
  return Math.max(-32_768, Math.min(32_767, Math.round(value)));
}
