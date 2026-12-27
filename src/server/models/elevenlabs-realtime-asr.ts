import WebSocket from "ws";
import {
  consumeProviderDispatchClaim,
  SPEECH_FAILURE_STATUS,
  speechFailureReason,
  type SpeechFailureReason,
  type SpeechStreamProvider,
  type SpeechStreamProviderConnection,
  type SpeechStreamProviderOpenInput,
  type SpeechStreamProviderSocket,
  type SpeechStreamProviderSocketFactory,
} from "./speech-stream-provider";
import { ModelHttpError } from "./errors";

// Protocol checked 2026-11-24:
// https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text/realtime
// Event reference checked 2026-11-24:
// https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/event-reference
// Server-side guide checked 2026-11-24:
// https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/server-side-streaming
//
// The server connects with the person's own key, like the Soniox adapter.
// The official server-side SDK sends the key in the `xi-api-key` WebSocket
// header, which Node's built-in WebSocket cannot do, so the default socket is
// the `ws` package with that header. Tests inject a fake socket factory and
// no network happens.
export const ELEVENLABS_REALTIME_MODEL = "scribe_v3_live";
const REALTIME_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
// Every message that ends a session in the event reference, read 2026-12-26,
// with the reason it gives. A message left out here would leave the person
// waiting for text that never comes.
const FAILURE_MESSAGES: ReadonlyMap<string, SpeechFailureReason | undefined> = new Map([
  ["error", undefined], ["auth_error", "provider_key_rejected"], ["quota_exceeded", "no_credit"],
  ["unaccepted_terms", "model_access"], ["rate_limited", "rate_limited"], ["commit_throttled", "rate_limited"],
  ["queue_overflow", undefined], ["resource_exhausted", undefined], ["session_time_limit_exceeded", undefined],
  ["input_error", undefined], ["invalid_request", undefined], ["chunk_size_exceeded", undefined],
  ["insufficient_audio_activity", undefined], ["transcriber_error", undefined],
]);
const MAX_TRANSCRIPT_BYTES = 256 * 1024;
const MAX_SOCKET_BUFFER_BYTES = 128 * 1024;
const SOCKET_DRAIN_TIMEOUT_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 8_000;

// The `ws` client is an EventEmitter; this adapts it to the EventTarget
// socket the speech stream path drives. A handshake refusal carries the HTTP
// status in its message, so it is attached to the error event for key mapping.
class WsHeaderSocket extends EventTarget implements SpeechStreamProviderSocket {
  private readonly socket: WebSocket;

  constructor(url: string, apiKey: string) {
    super();
    this.socket = new WebSocket(url, { headers: { "xi-api-key": apiKey } });
    this.socket.on("open", () => this.dispatchEvent(new Event("open")));
    this.socket.on("message", (data: WebSocket.RawData) => {
      const event = new Event("message");
      Object.defineProperty(event, "data", { value: data.toString() });
      this.dispatchEvent(event);
    });
    this.socket.on("error", (error: Error) => {
      const event = new Event("error");
      Object.defineProperty(event, "cause", { value: error });
      this.dispatchEvent(event);
    });
    this.socket.on("close", (code: number) => {
      const event = new Event("close");
      Object.defineProperty(event, "code", { value: code });
      this.dispatchEvent(event);
    });
  }

  get readyState(): number {
    return this.socket.readyState;
  }

  get bufferedAmount(): number {
    return this.socket.bufferedAmount;
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.socket.send(data as WebSocket.Data);
  }

  close(code?: number): void {
    try {
      if (this.socket.readyState === WebSocket.CONNECTING) this.socket.terminate();
      else if (this.socket.readyState === WebSocket.OPEN) this.socket.close(code ?? 1000);
    } catch { /* Preserve the provider failure. */ }
  }
}

export async function openElevenLabsRealtimeSession(
  input: SpeechStreamProviderOpenInput,
  options: { createSocket?: SpeechStreamProviderSocketFactory } = {},
): Promise<SpeechStreamProviderConnection> {
  const selection = {
    provider: "elevenlabs",
    model: ELEVENLABS_REALTIME_MODEL,
    fundingSource: "byok",
    sessionId: input.sessionId,
    learnerId: input.learnerId,
  } as const;
  const initialClaim = consumeProviderDispatchClaim(input.initialClaim, selection);
  if (input.provider !== selection.provider || input.model !== selection.model ||
    input.fundingSource !== selection.fundingSource || !input.credential || !input.sessionId) {
    throw new Error("ElevenLabs realtime configuration is incomplete");
  }

  const audioFormat = input.audioEncoding === "PCM_16KHZ" ? "pcm_16000" : "pcm_24000";
  const sampleRate = input.audioEncoding === "PCM_16KHZ" ? 16_000 : 24_000;
  const url = `${REALTIME_URL}?model_id=${ELEVENLABS_REALTIME_MODEL}&audio_format=${audioFormat}` +
    `&commit_strategy=manual`;
  const createSocket = options.createSocket ?? ((socketUrl: string) => new WsHeaderSocket(socketUrl, input.credential));
  const socket = createSocket(url);
  const bytesPerSecond = sampleRate * 2;
  const claims = [initialClaim];
  let audioBytes = 0;
  let endRequested = false;
  let commitSent = false;
  let closed = false;
  let committedText = "";
  let provisionalText = "";
  let sendQueue: Promise<void> = Promise.resolve();
  let settled = false;
  let resolveOpen!: () => void;
  let rejectOpen!: (error: Error) => void;

  const opened = new Promise<void>((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  const timeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    rejectOpen(new ModelHttpError(503, 0));
    closeQuietly(socket);
  }, HANDSHAKE_TIMEOUT_MS);
  timeout.unref?.();

  socket.addEventListener("open", () => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    resolveOpen();
  });

  socket.addEventListener("message", (event) => {
    if (!("data" in event) || typeof event.data !== "string") return;
    const text = event.data;
    if (Buffer.byteLength(text, "utf8") > MAX_TRANSCRIPT_BYTES) {
      input.onEvent({ type: "failure" });
      closeQuietly(socket);
      return;
    }

    let value: unknown;
    try { value = JSON.parse(text); } catch {
      input.onEvent({ type: "failure" });
      closeQuietly(socket);
      return;
    }
    if (!isRecord(value)) return;
    const kind = value.message_type;
    if (kind === "session_started") return;
    if ((typeof kind === "string" && FAILURE_MESSAGES.has(kind)) || typeof value.error_code === "number" ||
      typeof value.error_type === "string") {
      const reason = FAILURE_MESSAGES.get(String(kind)) ?? speechFailureReason(value.error_code) ??
        refusalReason([value.error_type, value.error, value.message]);
      input.onEvent({ type: "failure", ...(reason ? { reason } : {}) });
      closeQuietly(socket);
      return;
    }
    if (kind === "partial_transcript") {
      if (typeof value.text !== "string") return;
      provisionalText = value.text;
      emitCumulative();
      return;
    }
    if (kind === "committed_transcript") {
      if (typeof value.text !== "string") return;
      committedText += (committedText && !committedText.endsWith(" ") && !value.text.startsWith(" ") ? " " : "") +
        value.text;
      provisionalText = "";
      if (endRequested) {
        input.onEvent({ type: "transcript", transcript: committedText, final: true });
        closeQuietly(socket);
      } else emitCumulative();
    }
  });

  function emitCumulative(): void {
    const cumulative = committedText + provisionalText;
    if (Buffer.byteLength(cumulative, "utf8") > MAX_TRANSCRIPT_BYTES) {
      input.onEvent({ type: "failure" });
      closeQuietly(socket);
      return;
    }
    if (cumulative) input.onEvent({ type: "transcript", transcript: cumulative, final: false });
  }

  socket.addEventListener("error", (event) => {
    const reason = refusalReason([eventCauseMessage(event)]);
    if (!settled) {
      settled = true;
      clearTimeout(timeout);
      rejectOpen(new ModelHttpError(reason ? SPEECH_FAILURE_STATUS[reason] : 503, 0, "elevenlabs"));
    } else {
      input.onEvent({ type: "failure", ...(reason ? { reason } : {}) });
    }
  });

  socket.addEventListener("close", (event) => {
    closed = true;
    const code = "code" in event && typeof event.code === "number" ? event.code : 1006;
    if (!settled) {
      settled = true;
      clearTimeout(timeout);
      rejectOpen(new ModelHttpError(503, 0));
    }
    input.onEvent({ type: "closed", code });
  });

  try {
    await opened;
  } catch (error) {
    closeQuietly(socket);
    throw error;
  }

  return {
    extendCoverage(claim) {
      claims.push(consumeProviderDispatchClaim(claim, selection));
    },
    sendAudio(frame) {
      const operation = sendQueue.then(async () => {
        if (closed || socket.readyState !== 1 || endRequested || frame.byteLength === 0 || frame.byteLength % 2 !== 0) {
          throw new Error("ElevenLabs realtime audio frame is unavailable");
        }
        const coveredBytes = claims.reduce((sum, claim) => sum + claim.audioSeconds * bytesPerSecond, 0);
        if (audioBytes + frame.byteLength > coveredBytes) {
          throw new Error("ElevenLabs realtime audio exceeds its budget reservation");
        }
        await waitForSocketCapacity(socket);
        if (closed || socket.readyState !== 1 || endRequested) throw new Error("ElevenLabs realtime socket closed");
        input.beforeAudioSend?.();
        socket.send(JSON.stringify({
          message_type: "input_audio_chunk",
          audio_base_64: Buffer.from(frame).toString("base64"),
          commit: false,
          sample_rate: sampleRate,
        }));
        audioBytes += frame.byteLength;
      });
      sendQueue = operation.catch(() => undefined);
      return operation;
    },
    async endStream() {
      if (endRequested || closed) return;
      endRequested = true;
      await sendQueue;
      if (socket.readyState !== 1 || closed || commitSent) return;
      commitSent = true;
      // The only documented way to commit is an audio chunk with commit set; a
      // separate "commit" message does not exist in the protocol.
      socket.send(JSON.stringify({
        message_type: "input_audio_chunk", audio_base_64: "", commit: true, sample_rate: sampleRate,
      }));
    },
    close() {
      if (closed) return;
      closed = true;
      endRequested = true;
      closeQuietly(socket);
    },
  };
}

export const elevenLabsRealtimeSpeechProvider: SpeechStreamProvider = {
  open(input, options) {
    return openElevenLabsRealtimeSession(input, options);
  },
};

function eventCauseMessage(event: Event): unknown {
  return "cause" in event ? (event as { cause?: unknown }).cause : undefined;
}

// A refused handshake carries its HTTP status only in the text of the error.
function refusalReason(values: unknown[]): SpeechFailureReason | undefined {
  const text = values.map((value) =>
    value instanceof Error ? `${value.name} ${value.message}` : typeof value === "string" ? value : "").join(" ");
  if (/\b401\b|unauthorized|invalid_api_key/i.test(text)) return "provider_key_rejected";
  return speechFailureReason(Number(/\b(402|403|404|429)\b/.exec(text)?.[1])) ??
    (/forbidden/i.test(text) ? "model_access" : undefined);
}

async function waitForSocketCapacity(socket: SpeechStreamProviderSocket): Promise<void> {
  const deadline = Date.now() + SOCKET_DRAIN_TIMEOUT_MS;
  while (socket.bufferedAmount > MAX_SOCKET_BUFFER_BYTES) {
    if (Date.now() >= deadline || socket.readyState !== 1) throw new Error("ElevenLabs realtime socket is not draining");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function closeQuietly(socket: SpeechStreamProviderSocket): void {
  try { if (socket.readyState < 2) socket.close(1000); } catch { /* Preserve the provider failure. */ }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
