import type { SpeechStreamDispatchClaim } from "../budget/speech-stream";
import type { SpeechStreamAudioEncoding } from "@/shared/contracts";
import type {
  SpeechStreamProvider,
  SpeechStreamProviderConnection,
  SpeechStreamProviderEvent,
  SpeechStreamProviderOpenInput,
  SpeechStreamProviderSocket,
  SpeechStreamProviderSocketFactory,
  SpeechStreamFundingSource,
  SpeechStreamProviderId,
} from "./speech-stream-provider";
import { consumeProviderDispatchClaim } from "./speech-stream-provider";

export const META_REALTIME_MODEL = "muse-voice-transcribe-1.0";
export const MAX_STREAM_TRANSCRIPT_BYTES = 256 * 1024;

const REALTIME_URL = "wss://api.meta.ai/v1/asr/realtime";
const MAX_SOCKET_BUFFER_BYTES = 128 * 1024;
const SOCKET_DRAIN_TIMEOUT_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 8_000;

export type MetaRealtimeSocket = SpeechStreamProviderSocket;

export type MetaRealtimeSocketFactory = SpeechStreamProviderSocketFactory;

export type MetaRealtimeEvent = SpeechStreamProviderEvent;

export type MetaRealtimeConnection = SpeechStreamProviderConnection;

export interface OpenMetaRealtimeInput {
  sessionId: string;
  learnerId: string;
  apiKey: string;
  provider?: SpeechStreamProviderId;
  model?: string;
  fundingSource?: SpeechStreamFundingSource;
  audioEncoding: SpeechStreamAudioEncoding;
  initialClaim: SpeechStreamDispatchClaim;
  beforeAudioSend?(): void;
  onEvent(event: MetaRealtimeEvent): void;
}

export async function openMetaRealtimeSession(
  input: OpenMetaRealtimeInput,
  options: { createSocket?: MetaRealtimeSocketFactory; mock?: boolean } = {},
): Promise<MetaRealtimeConnection> {
  const selection = {
    provider: input.provider ?? "meta",
    model: input.model ?? META_REALTIME_MODEL,
    fundingSource: input.fundingSource ?? "hosted",
    sessionId: input.sessionId,
    learnerId: input.learnerId,
  } as const;
  const initialClaim = consumeProviderDispatchClaim(input.initialClaim, selection);
  if (selection.provider !== "meta" || selection.model !== META_REALTIME_MODEL ||
    selection.fundingSource !== "hosted") throw new Error("Meta realtime selection is invalid");
  if ((!input.apiKey && !options.mock) || !input.sessionId) {
    throw new Error("Meta realtime configuration is incomplete");
  }

  const url = new URL(REALTIME_URL);
  url.searchParams.set("sessionId", input.sessionId);
  const createSocket = options.mock
    ? createMockMetaRealtimeSocket
    : options.createSocket ?? createNodeWebSocket;
  const socket = createSocket(url.toString());
  const bps = input.audioEncoding === "PCM_16KHZ" ? 32_000 : 48_000;
  const claims = [initialClaim];
  let sentAudioBytes = 0;
  let endSent = false;
  let endRequested = false;
  let connectionClosed = false;
  let sendQueue: Promise<void> = Promise.resolve();
  let handshakeComplete = false;
  let settled = false;
  let resolveHandshake!: () => void;
  let rejectHandshake!: (error: Error) => void;

  const handshake = new Promise<void>((resolve, reject) => {
    resolveHandshake = resolve;
    rejectHandshake = reject;
  });
  const timeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    rejectHandshake(new Error("Meta realtime handshake timed out"));
    closeQuietly(socket);
  }, HANDSHAKE_TIMEOUT_MS);
  timeout.unref?.();

  socket.addEventListener("open", () => {
    if (settled) return;
    try {
      socket.send(JSON.stringify({
        authorization: { accessToken: `Bearer ${input.apiKey}` },
        audioEncoding: input.audioEncoding,
        model: META_REALTIME_MODEL,
        mode: "PUSH_TO_TALK",
        partialMode: "CUMULATIVE",
        emitAudioProgress: false,
      }));
    } catch {
      settled = true;
      clearTimeout(timeout);
      rejectHandshake(new Error("Meta realtime handshake failed"));
      closeQuietly(socket);
    }
  });

  socket.addEventListener("message", (event) => {
    if (!("data" in event) || typeof event.data !== "string") return;
    if (settled && !handshakeComplete) return;
    const text = event.data;
    if (Buffer.byteLength(text, "utf8") > MAX_STREAM_TRANSCRIPT_BYTES) {
      input.onEvent({ type: "failure" });
      closeQuietly(socket);
      return;
    }

    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      if (handshakeComplete) input.onEvent({ type: "failure" });
      else {
        settled = true;
        clearTimeout(timeout);
        rejectHandshake(new Error("Meta realtime handshake failed"));
      }
      closeQuietly(socket);
      return;
    }
    if (!isRecord(value)) return;

    if (!handshakeComplete) {
      if (typeof value.type === "undefined" && value.sessionId === input.sessionId) {
        handshakeComplete = true;
        settled = true;
        clearTimeout(timeout);
        resolveHandshake();
      } else {
        settled = true;
        clearTimeout(timeout);
        rejectHandshake(new Error("Meta realtime handshake failed"));
        closeQuietly(socket);
      }
      return;
    }

    if (value.type === "error") {
      input.onEvent({ type: "failure" });
      return;
    }
    if (value.type !== "transcript") return;
    if (typeof value.transcript !== "string" ||
      Buffer.byteLength(value.transcript, "utf8") > MAX_STREAM_TRANSCRIPT_BYTES) {
      input.onEvent({ type: "failure" });
      closeQuietly(socket);
      return;
    }
    input.onEvent({ type: "transcript", transcript: value.transcript, final: value.final === true });
  });

  socket.addEventListener("error", () => {
    if (!handshakeComplete) {
      settled = true;
      clearTimeout(timeout);
      rejectHandshake(new Error("Meta realtime connection failed"));
    } else {
      input.onEvent({ type: "failure" });
    }
  });

  socket.addEventListener("close", (event) => {
    const code = "code" in event && typeof event.code === "number" ? event.code : 1006;
    if (!handshakeComplete) {
      settled = true;
      clearTimeout(timeout);
      rejectHandshake(new Error("Meta realtime connection closed before ready"));
    }
    input.onEvent({ type: "closed", code });
  });

  try {
    await handshake;
  } catch (error) {
    closeQuietly(socket);
    throw error;
  }

  return {
    extendCoverage(claim) {
      const issued = consumeProviderDispatchClaim(claim, selection);
      claims.push(issued);
    },
    sendAudio(frame) {
      const operation = sendQueue.then(async () => {
        if (socket.readyState !== 1 || connectionClosed || endRequested || frame.byteLength === 0 || frame.byteLength % 2 !== 0) {
          throw new Error("Meta realtime audio frame is unavailable");
        }
        const coveredBytes = claims.reduce((sum, claim) => sum + claim.audioSeconds * bps, 0);
        if (sentAudioBytes + frame.byteLength > coveredBytes) {
          throw new Error("Meta realtime audio exceeds its budget reservation");
        }
        await waitForSocketCapacity(socket);
        if (socket.readyState !== 1 || connectionClosed || endRequested) {
          throw new Error("Meta realtime socket closed before the audio frame was sent");
        }
        input.beforeAudioSend?.();
        if (socket.readyState !== 1 || connectionClosed || endRequested) {
          throw new Error("Meta realtime socket closed before the audio frame was sent");
        }
        const currentCoveredBytes = claims.reduce((sum, claim) => sum + claim.audioSeconds * bps, 0);
        if (sentAudioBytes + frame.byteLength > currentCoveredBytes) {
          throw new Error("Meta realtime audio exceeds its budget reservation");
        }
        socket.send(frame);
        sentAudioBytes += frame.byteLength;
      });
      sendQueue = operation.catch(() => undefined);
      return operation;
    },
    async endStream() {
      if (endRequested || connectionClosed) return;
      endRequested = true;
      await sendQueue;
      if (socket.readyState !== 1 || connectionClosed || endSent) return;
      endSent = true;
      socket.send(JSON.stringify({ type: "endStream" }));
    },
    close() {
      connectionClosed = true;
      endSent = true;
      endRequested = true;
      closeQuietly(socket);
    },
  };
}

export const metaRealtimeSpeechProvider: SpeechStreamProvider = {
  open(input: SpeechStreamProviderOpenInput, options) {
    return openMetaRealtimeSession({
      sessionId: input.sessionId,
      learnerId: input.learnerId,
      apiKey: input.credential,
      provider: input.provider,
      model: input.model,
      fundingSource: input.fundingSource,
      audioEncoding: input.audioEncoding,
      initialClaim: input.initialClaim,
      beforeAudioSend: input.beforeAudioSend,
      onEvent: input.onEvent,
    }, options);
  },
};

async function waitForSocketCapacity(socket: MetaRealtimeSocket): Promise<void> {
  const deadline = Date.now() + SOCKET_DRAIN_TIMEOUT_MS;
  while (socket.bufferedAmount > MAX_SOCKET_BUFFER_BYTES) {
    if (Date.now() >= deadline || socket.readyState !== 1) {
      throw new Error("Meta realtime socket is not draining");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function createNodeWebSocket(url: string): MetaRealtimeSocket {
  if (typeof WebSocket === "undefined") throw new Error("WebSocket is unavailable in this runtime");
  return new WebSocket(url);
}

function createMockMetaRealtimeSocket(url: string): MetaRealtimeSocket {
  const socket = new MockMetaRealtimeSocket(url);
  return socket;
}

function closeQuietly(socket: MetaRealtimeSocket): void {
  try {
    if (socket.readyState < 2) socket.close(1000);
  } catch {
    // A failed close is already handled as an uncertain stream outcome.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class MockMetaRealtimeSocket extends EventTarget implements MetaRealtimeSocket {
  readyState = 0;
  bufferedAmount = 0;
  private readonly sessionId: string;
  private audioFrames = 0;

  constructor(url: string) {
    super();
    this.sessionId = new URL(url).searchParams.get("sessionId") ?? "";
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Mock socket is closed");
    if (typeof data !== "string") {
      this.audioFrames += 1;
      if (this.audioFrames === 1) this.message({ type: "transcript", transcript: "Mocked dictation", final: false });
      return;
    }
    const message: unknown = JSON.parse(data);
    if (!isRecord(message)) return;
    if (message.type === "endStream") {
      this.message({ type: "transcript", transcript: "Mocked dictation", final: true });
      setTimeout(() => this.close(1000), 0);
      return;
    }
    if (message.authorization && message.audioEncoding) this.message({ sessionId: this.sessionId });
  }

  close(code = 1000): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    const event = new Event("close");
    Object.defineProperty(event, "code", { value: code });
    this.dispatchEvent(event);
  }

  private message(value: unknown): void {
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    queueMicrotask(() => this.dispatchEvent(event));
  }
}
