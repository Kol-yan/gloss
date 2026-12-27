import { createGateway } from "@ai-sdk/gateway";
import { NoTranscriptGeneratedError, experimental_streamTranscribe as streamTranscribe } from "ai";
import type { SpeechStreamAudioEncoding } from "@/shared/contracts";
import type { SpeechStreamDispatchClaim } from "../budget/speech-stream";
import {
  consumeProviderDispatchClaim,
  speechFailureReason,
  type SpeechFailureReason,
  type SpeechStreamProvider,
  type SpeechStreamProviderConnection,
  type SpeechStreamProviderOpenInput,
  type SpeechStreamProviderSocketFactory,
} from "./speech-stream-provider";
import { ModelHttpError } from "./errors";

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
        rejectSocketOpen(new ModelHttpError(knownStatus(event) ?? 503, 0, "vercel"));
      }, { once: true });
      socket.addEventListener("close", () => {
        if (socketOpenSettled) return;
        socketOpenSettled = true;
        clearTimeout(startTimeout);
        rejectSocketOpen(new ModelHttpError(503, 0, "vercel"));
      }, { once: true });
    }
    return socket;
  } as unknown as NonNullable<Parameters<typeof createGateway>[0]>["webSocket"];
  const startTimeout = setTimeout(() => {
    if (socketOpenSettled) return;
    socketOpenSettled = true;
    rejectSocketOpen(new ModelHttpError(503, 0, "vercel"));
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
  // Segments are keyed by our own keys, not the provider's ids: a provider
  // may reuse an id for the next utterance after it finalized one, or
  // finalize without the id its partials carried. A finalized segment is
  // never revised again, so earlier words never vanish from the pill.
  const segments = new SpeechSegments();
  let inputEnded = false;
  let closed = false;
  let sendQueue: Promise<void> = Promise.resolve();

  const consume = async (): Promise<void> => {
    try {
      for await (const part of result.fullStream) {
        if (closed) break;
        if (part.type === "transcript-delta") {
          segments.delta(part.id, part.delta);
          sendCumulative();
        } else if (part.type === "transcript-partial") {
          segments.partial(part.id, part.text);
          sendCumulative();
        } else if (part.type === "transcript-final") {
          segments.final(part.id, part.text);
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
            ...failureReason(part.error),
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
            ...failureReason(error),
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

  function sendCumulative(): void {
    sendTranscript(segments.text(), false);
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

function knownStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = error as { status?: unknown; statusCode?: unknown };
  return [value.status, value.statusCode].find((status): status is number => speechFailureReason(status) !== undefined);
}

function failureReason(error: unknown): { reason?: SpeechFailureReason } {
  const reason = speechFailureReason(knownStatus(error));
  return reason ? { reason } : {};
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

/**
 * Builds the live transcript from transcript parts. Providers differ in what a
 * partial means: a whole revisable hypothesis of its segment, or only the
 * uncommitted tail after the segment's committed deltas; some clear it to ""
 * when the speaker pauses, before the words are committed. Words once shown
 * therefore stay: committed text is never replaced by a partial, and a
 * partial cleared to "" leaves its last words in place until they are
 * committed. A final closes the utterance: it resolves every open partial and
 * releases the provider's ids, so a reused id starts a new segment.
 */
export class SpeechSegments {
  private readonly segments: Array<{ key: number; committed?: string; partial?: string; held?: string; mid?: boolean }> = [];
  private readonly open = new Map<string, number>();
  private anonymous: number | null = null;
  private next = 0;

  partial(id: string | undefined, text: string): void {
    const segment = this.segment(this.keyFor(id));
    if (text.trim() === "") {
      if (segment.partial?.trim()) segment.held = segment.partial;
      segment.partial = undefined;
    } else {
      segment.partial = text;
      segment.held = undefined;
      segment.mid = false;
    }
  }

  delta(id: string | undefined, delta: string): void {
    const segment = this.segment(this.keyFor(id));
    const previous = segment.committed ?? "";
    segment.committed = previous + delta;
    segment.held = undefined;
    if (segment.partial === undefined) return;
    if (startsWithWords(segment.committed, segment.partial)) {
      segment.partial = undefined;
      segment.mid = false;
      return;
    }
    // A partial that already starts with the words committed before this delta
    // is a whole hypothesis of the segment (its first word may repeat), not a
    // tail: leave it for the display join to show once.
    if (startsWithWords(segment.partial, previous)) return;
    // A token-by-token commit may cover only the leading words of a
    // provisional tail (delta "test " over partial "test again"): consume the
    // matched prefix and keep the uncovered remainder. Only a delta that
    // actually carried letters or numbers may consume, so an empty or
    // punctuation-only delta never eats a genuine repeat of the tail.
    const rest = consumePartialPrefix(segment.partial, delta);
    segment.partial = rest?.text;
    segment.mid = rest?.mid ?? false;
  }

  final(id: string | undefined, text: string): void {
    const key = id !== undefined && this.open.has(id) ? this.open.get(id)! : this.anonymous ?? this.keyFor(id);
    const segment = this.segment(key);
    segment.committed = text;
    for (const other of this.segments) {
      other.partial = undefined;
      if (other.key === key || other.committed !== undefined) other.held = undefined;
    }
    this.open.clear();
    this.anonymous = null;
  }

  text(): string {
    return this.segments.map((segment) => renderSegment(segment)).reduce(joinTranscriptText, "");
  }

  private segment(key: number): { key: number; committed?: string; partial?: string; held?: string; mid?: boolean } {
    let segment = this.segments.find((item) => item.key === key);
    if (!segment) {
      segment = { key };
      this.segments.push(segment);
    }
    return segment;
  }

  private keyFor(id: string | undefined): number {
    if (id === undefined) {
      this.anonymous ??= this.next++;
      return this.anonymous;
    }
    let key = this.open.get(id);
    if (key === undefined) {
      key = this.next++;
      this.open.set(id, key);
    }
    return key;
  }
}

function renderSegment(segment: { committed?: string; partial?: string; held?: string; mid?: boolean }): string {
  const committed = segment.committed ?? "";
  const pending = segment.partial ?? segment.held ?? "";
  if (!committed.trim()) return pending;
  if (!pending.trim()) return committed;
  // A whole hypothesis repeats the committed words; a tail continues them.
  if (startsWithWords(pending, committed)) return pending;
  // The commit stopped inside a word of the tail ("test" of "testing"): the
  // rest continues that word without a space.
  return segment.mid && segment.partial !== undefined ? `${committed}${pending}` : joinTranscriptText(committed, pending);
}

function consumePartialPrefix(partial: string, delta: string): { text: string; mid: boolean } | undefined {
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "");
  const carried = normalize(delta).split(/\s+/).filter(Boolean);
  const keep = { text: partial, mid: false };
  if (carried.length === 0) return keep;
  const spans: Array<{ word: string; start: number; end: number }> = [];
  for (const match of partial.matchAll(/\S+/gu)) {
    const word = normalize(match[0]);
    if (word) spans.push({ word, start: match.index, end: match.index + match[0].length });
  }
  if (spans.length === 0) return keep;
  const covered = Math.min(carried.length, spans.length);
  if (carried.length > spans.length) {
    for (let index = 0; index < covered; index += 1) {
      if (spans[index]!.word !== carried[index]) return keep;
    }
    return undefined;
  }
  for (let index = 0; index < covered - 1; index += 1) {
    if (spans[index]!.word !== carried[index]) return keep;
  }
  const last = carried.length - 1;
  const span = spans[last];
  const word = carried[last]!;
  if (span && span.word !== word) {
    // A delta that ends inside a word ("test" while the tail says "testing")
    // consumes only the letters it carried; the rest continues the word.
    if (!/[\p{L}\p{N}]$/u.test(delta) || !span.word.startsWith(word)) return keep;
    let seen = 0;
    let cut = span.start;
    for (const char of partial.slice(span.start, span.end)) {
      if (/[\p{L}\p{N}]/u.test(char)) seen += 1;
      cut += char.length;
      if (seen === word.length) break;
    }
    return { text: partial.slice(cut), mid: true };
  }
  if (!span) return keep;
  if (spans.length <= carried.length) return undefined;
  const remainder = partial.slice(span.end).trimStart();
  if (!normalize(remainder).split(/\s+/).filter(Boolean).length) return undefined;
  return { text: remainder, mid: false };
}

function startsWithWords(text: string, prefix: string): boolean {
  const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);
  const head = words(prefix);
  const all = words(text);
  return head.length > 0 && head.length <= all.length && head.every((word, index) => all[index] === word);
}
