// Live dictation for the web answer field: the microphone is read as 16 kHz
// PCM, sent in small frames to /api/speech/stream, and partial text comes
// back while the learner is still speaking. When the server says live
// dictation is not available, the caller falls back to record-then-transcribe.
import { blockPronunciationForMicrophone } from "./pronunciation";
import type { TranscribeResult, VoiceErrorReason } from "./types";

export type LiveStartResult =
  | { ok: true; session: LiveSession }
  | { ok: false; reason: "fallback" | Extract<VoiceErrorReason, "mic_blocked" | "no_microphone" | "unsupported"> };

export type LiveSession = {
  // Ends the recording and resolves with the final text.
  stop: () => Promise<TranscribeResult>;
  cancel: () => void;
};

export type LiveStarter = (options: {
  recordingId: string;
  // The practice exercise being answered, when this stream is a practice
  // answer rather than ordinary dictation.
  practiceAttemptId?: string;
  onPartial: (text: string) => void;
  signal: AbortSignal;
}) => Promise<LiveStartResult>;

const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 4096; // 8 KB of 16-bit PCM, under the 16 KB frame limit
const MAX_SECONDS = 300;

type Json = Record<string, unknown>;

async function call(path: string, init: RequestInit): Promise<{ status: number; body: Json | null }> {
  const response = await fetch(path, { ...init, cache: "no-store" });
  let body: Json | null = null;
  try {
    body = (await response.json()) as Json;
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

function toPcm(samples: Float32Array): Uint8Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return new Uint8Array(out.buffer);
}

export const startLiveStream: LiveStarter = async ({ recordingId, practiceAttemptId, onPartial, signal }) => {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
    return { ok: false, reason: "fallback" };
  }
  // Ask the server first: no microphone prompt when live text is not offered.
  const started = await call("/api/speech/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      recordingId,
      audioEncoding: "PCM_16KHZ",
      maxDurationSeconds: MAX_SECONDS,
      ...(practiceAttemptId ? { practiceAttemptId } : {}),
    }),
    signal,
  }).catch(() => null);
  if (!started || started.status !== 201 || typeof started.body?.sessionId !== "string") return { ok: false, reason: "fallback" };
  const sessionId = started.body.sessionId;
  const base = `/api/speech/stream/${sessionId}`;
  const cancelRemote = () => void fetch(`${base}/cancel`, { method: "POST" }).catch(() => undefined);

  let release: () => void;
  try {
    release = blockPronunciationForMicrophone();
  } catch {
    cancelRemote();
    return { ok: false, reason: "unsupported" };
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    release();
    cancelRemote();
    const name = error instanceof DOMException ? error.name : "";
    const missing = name === "NotFoundError" || name === "OverconstrainedError" || name === "NotReadableError";
    return { ok: false, reason: missing ? "no_microphone" : "mic_blocked" };
  }

  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(FRAME_SAMPLES, 1, 1);
  let closed = false;
  let sequence = 0;
  let sending: Promise<void> = Promise.resolve();
  let failed = false;
  let after = 0;
  let finalText: string | null = null;
  let streamError: string | null = null;

  const close = () => {
    if (closed) return;
    closed = true;
    processor.onaudioprocess = null;
    try { source.disconnect(); processor.disconnect(); } catch { /* already disconnected */ }
    stream.getTracks().forEach((track) => track.stop());
    void context.close().catch(() => undefined);
    release();
  };

  processor.onaudioprocess = (event) => {
    if (closed) return;
    const frame = toPcm(new Float32Array(event.inputBuffer.getChannelData(0)));
    const seq = sequence;
    sequence += 1;
    sending = sending.then(async () => {
      if (failed) return;
      const result = await call(`${base}/audio`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Audio-Sequence": String(seq) },
        body: frame as BodyInit,
      }).catch(() => null);
      if (!result || result.status >= 300) failed = true;
    });
  };
  source.connect(processor);
  processor.connect(context.destination);

  // Partial text arrives while the learner speaks. The loop ends on the final
  // text, an error, or cancel.
  const poller = (async () => {
    while (!closed || finalText === null) {
      if (signal.aborted || streamError) return;
      const result = await call(`${base}/events?after=${after}&waitMs=2000`, { method: "GET", signal }).catch(() => null);
      if (!result || result.status !== 200) { streamError = "failed"; return; }
      const events = (result.body?.events ?? []) as Array<{ id: number; type: string; text?: string; code?: string }>;
      for (const item of events) {
        after = Math.max(after, item.id);
        if (item.type === "Partial" && !closed) onPartial(item.text ?? "");
        else if (item.type === "Final") { finalText = item.text ?? ""; return; }
        else if (item.type === "Error") { streamError = item.code ?? "failed"; return; }
      }
    }
  })();

  return {
    ok: true,
    session: {
      stop: async () => {
        close();
        await sending;
        if (failed) { cancelRemote(); return { ok: false, reason: "failed" }; }
        await call(`${base}/stop`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lastAudioSequence: sequence - 1 }),
        }).catch(() => null);
        await poller;
        if (finalText !== null) return { ok: true, text: finalText };
        const reason = streamError === "ai_disabled" ? "service_off"
          : streamError === "provider_key_rejected" ? "provider_key_rejected"
          : "failed";
        return { ok: false, reason };
      },
      cancel: () => {
        close();
        failed = true;
        cancelRemote();
      },
    },
  };
};
