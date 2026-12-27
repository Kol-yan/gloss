import type { SpeechStreamAudioEncoding } from "@/shared/contracts";
import type { SpeechStreamDispatchClaim } from "../budget/speech-stream";
import {
  consumeProviderDispatchClaim,
  speechFailureReason,
  type SpeechFailureReason,
  type SpeechStreamProvider,
  type SpeechStreamProviderConnection,
  type SpeechStreamProviderOpenInput,
  type SpeechStreamProviderSocket,
  type SpeechStreamProviderSocketFactory,
} from "./speech-stream-provider";
import { ModelHttpError } from "./errors";

// Protocol checked 2026-11-21: https://docs.soniox.com/api-reference/stt/websocket-api
// WebSocket credentials checked 2026-11-21: https://docs.soniox.com/authentication/websocket-authentication
// Model and PCM format checked 2026-11-21: https://docs.soniox.com/stt/rt/real-time-transcription
export const SONIOX_REALTIME_MODEL = "stt-rt-v6";
const REALTIME_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
const MAX_TRANSCRIPT_BYTES = 256 * 1024;
const MAX_SOCKET_BUFFER_BYTES = 128 * 1024;
const SOCKET_DRAIN_TIMEOUT_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 8_000;
// The server closes a session that is silent for 20 seconds and asks for a
// sign of life every 5 to 10: https://docs.soniox.com/stt/rt/connection-keepalive
const KEEPALIVE_INTERVAL_MS = 8_000;

export async function openSonioxRealtimeSession(
  input: SpeechStreamProviderOpenInput,
  options: { createSocket?: SpeechStreamProviderSocketFactory } = {},
): Promise<SpeechStreamProviderConnection> {
  const selection = {
    provider: "soniox",
    model: SONIOX_REALTIME_MODEL,
    fundingSource: "byok",
    sessionId: input.sessionId,
    learnerId: input.learnerId,
  } as const;
  const initialClaim = consumeProviderDispatchClaim(input.initialClaim, selection);
  if (input.provider !== selection.provider || input.model !== selection.model ||
    input.fundingSource !== selection.fundingSource || !input.credential || !input.sessionId) {
    throw new Error("Soniox realtime configuration is incomplete");
  }

  const createSocket = options.createSocket ?? createNodeWebSocket;
  const socket = createSocket(REALTIME_URL, ["soniox-api-key", input.credential]);
  const bytesPerSecond = sonioxBytesPerSecond(input.audioEncoding);
  const claims = [initialClaim];
  let audioBytes = 0;
  let endRequested = false;
  let endSent = false;
  let closed = false;
  let finished = false;
  let finalText = "";
  let sendQueue: Promise<void> = Promise.resolve();
  let keepalive: ReturnType<typeof setInterval> | null = null;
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
    rejectOpen(new ModelHttpError(503, 0, "soniox"));
    closeQuietly(socket);
  }, HANDSHAKE_TIMEOUT_MS);
  timeout.unref?.();

  socket.addEventListener("open", () => {
    if (settled) return;
    try {
      socket.send(JSON.stringify({
        model: SONIOX_REALTIME_MODEL,
        audio_format: "pcm_s16le",
        sample_rate: sampleRate(input.audioEncoding),
        num_channels: 1,
      }));
      settled = true;
      clearTimeout(timeout);
      keepalive = setInterval(() => {
        if (!closed && !endRequested && socket.readyState === 1) {
          try { socket.send(JSON.stringify({ type: "keepalive" })); } catch { input.onEvent({ type: "failure" }); }
        }
      }, KEEPALIVE_INTERVAL_MS);
      keepalive.unref?.();
      resolveOpen();
    } catch {
      settled = true;
      clearTimeout(timeout);
      rejectOpen(new ModelHttpError(503, 0, "soniox"));
      closeQuietly(socket);
    }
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
    if (typeof value.error_code === "number" || typeof value.error_type === "string" || value.type === "error") {
      const reason = failureReason(value.error_code, value.error_type);
      input.onEvent({ type: "failure", ...(reason ? { reason } : {}) });
      closeQuietly(socket);
      return;
    }
    if (!Array.isArray(value.tokens)) {
      if (value.finished === true) finishTranscript();
      return;
    }

    let finalized = "";
    let provisional = "";
    for (const item of value.tokens) {
      if (!isRecord(item) || typeof item.text !== "string" || typeof item.is_final !== "boolean") continue;
      if (item.is_final) finalized += item.text;
      else provisional += item.text;
    }
    finalText += finalized;
    const cumulative = finalText + provisional;
    if (Buffer.byteLength(cumulative, "utf8") > MAX_TRANSCRIPT_BYTES) {
      input.onEvent({ type: "failure" });
      closeQuietly(socket);
      return;
    }
    if (cumulative) input.onEvent({ type: "transcript", transcript: cumulative, final: false });
    if (value.finished === true) finishTranscript();
  });

  socket.addEventListener("error", () => {
    if (!settled) {
      settled = true;
      clearTimeout(timeout);
      rejectOpen(new ModelHttpError(503, 0, "soniox"));
    } else input.onEvent({ type: "failure" });
  });

  socket.addEventListener("close", (event) => {
    closed = true;
    if (keepalive) clearInterval(keepalive);
    const code = "code" in event && typeof event.code === "number" ? event.code : 1006;
    if (!settled) {
      settled = true;
      clearTimeout(timeout);
      rejectOpen(new ModelHttpError(503, 0, "soniox"));
    }
    input.onEvent({ type: "closed", code });
  });

  function finishTranscript(): void {
    if (finished) return;
    finished = true;
    input.onEvent({ type: "transcript", transcript: finalText, final: true });
  }

  try {
    await opened;
  } catch (error) {
    if (keepalive) clearInterval(keepalive);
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
          throw new Error("Soniox realtime audio frame is unavailable");
        }
        const coveredBytes = claims.reduce((sum, claim) => sum + claim.audioSeconds * bytesPerSecond, 0);
        if (audioBytes + frame.byteLength > coveredBytes) {
          throw new Error("Soniox realtime audio exceeds its budget reservation");
        }
        await waitForSocketCapacity(socket);
        input.beforeAudioSend?.();
        if (closed || socket.readyState !== 1 || endRequested) throw new Error("Soniox realtime socket closed");
        socket.send(frame);
        audioBytes += frame.byteLength;
      });
      sendQueue = operation.catch(() => undefined);
      return operation;
    },
    async endStream() {
      if (endRequested || closed) return;
      endRequested = true;
      await sendQueue;
      if (socket.readyState !== 1 || closed || endSent) return;
      endSent = true;
      socket.send("");
    },
    close() {
      if (closed) return;
      closed = true;
      endRequested = true;
      if (keepalive) clearInterval(keepalive);
      closeQuietly(socket);
    },
  };
}

export const sonioxRealtimeSpeechProvider: SpeechStreamProvider = {
  open(input, options) {
    return openSonioxRealtimeSession(input, options);
  },
};

// https://docs.soniox.com/api-reference/errors, read 2026-12-26
function failureReason(code: unknown, type: unknown): SpeechFailureReason | undefined {
  const name = typeof type === "string" ? type.toLowerCase() : "";
  if (name === "unauthenticated" || name === "unauthorized") return "provider_key_rejected";
  if (name === "model_not_available" || name === "permission_denied" || name === "forbidden") return "model_access";
  return speechFailureReason(code);
}

function sampleRate(encoding: SpeechStreamAudioEncoding): number {
  return encoding === "PCM_16KHZ" ? 16_000 : 24_000;
}

function sonioxBytesPerSecond(encoding: SpeechStreamAudioEncoding): number {
  return sampleRate(encoding) * 2;
}

async function waitForSocketCapacity(socket: SpeechStreamProviderSocket): Promise<void> {
  const deadline = Date.now() + SOCKET_DRAIN_TIMEOUT_MS;
  while (socket.bufferedAmount > MAX_SOCKET_BUFFER_BYTES) {
    if (Date.now() >= deadline || socket.readyState !== 1) throw new Error("Soniox realtime socket is not draining");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function createNodeWebSocket(url: string, protocols?: string[]): SpeechStreamProviderSocket {
  if (typeof WebSocket === "undefined") throw new Error("WebSocket is unavailable in this runtime");
  return new WebSocket(url, protocols);
}

function closeQuietly(socket: SpeechStreamProviderSocket): void {
  try { if (socket.readyState < 2) socket.close(1000); } catch { /* Preserve the provider failure. */ }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
