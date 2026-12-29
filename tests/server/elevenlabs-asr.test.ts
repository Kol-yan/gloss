import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "@/server/config";
import { createByokSession } from "@/server/auth/byok";

import { handleAddKey, type HandlerOptions } from "@/server/models/screen-handlers";
import { asrPrice } from "@/server/models/prices";
import { getModelDescriptor, getProviderDescriptor } from "@/server/models/catalog";
import { ModelQuotaError } from "@/server/models/errors";
import { createTempDb, type TempDb } from "./helpers/db";

vi.mock("@/server/budget/provider-request", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/budget/provider-request")>();
  return { ...original, sendProviderRequest: vi.fn() };
});

import { sendProviderRequest } from "@/server/budget/provider-request";
import { elevenLabsTranscribe } from "@/server/models/elevenlabs-asr";
import { openElevenLabsRealtimeSession } from "@/server/models/elevenlabs-realtime-asr";
import type { SpeechStreamProviderSocket } from "@/server/models/speech-stream-provider";
import { claimSpeechStreamDispatch } from "@/server/budget/speech-stream";
import { reserve } from "@/server/budget";
import { SPEECH_STREAM_ROLE } from "@/server/budget/speech-stream";
import { getConfig } from "@/server/config";

const config = { publicUrl: "http://localhost:3000", modelMock: true } as AppConfig;
const ELEVENLABS_FAKE_KEY = `elevenlabs-test-credential-123456789`;

// A recorded ElevenLabs batch answer, trimmed to the fields Gloss reads:
// https://elevenlabs.io/docs/api-reference/speech-to-text/convert
const BATCH_FIXTURE = {
  language_code: "eng",
  language_probability: 0.99,
  text: "  Hello from the recorded fixture.  ",
  words: [{ text: "Hello", start: 0.1, end: 0.4, type: "word", logprob: -0.1 }],
  audio_duration_secs: 3.5,
};

function put(body: unknown): Request {
  return new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(body) });
}

class FakeElevenLabsSocket extends EventTarget implements SpeechStreamProviderSocket {
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: string[] = [];

  constructor(private readonly script: Array<(socket: FakeElevenLabsSocket) => void>,
    private readonly refuseHandshake = false) {
    super();
    queueMicrotask(() => {
      if (this.refuseHandshake) {
        const refused = new Event("error");
        Object.defineProperty(refused, "cause", { value: new Error("Unexpected server response: 401") });
        this.dispatchEvent(refused);
      }
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
      for (const step of this.script) step(this);
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(String(data));
  }

  close(code = 1000): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    const event = new Event("close");
    Object.defineProperty(event, "code", { value: code });
    this.dispatchEvent(event);
  }

  receive(value: unknown): void {
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    queueMicrotask(() => this.dispatchEvent(event));
  }
}

function claimFor(input: { sessionId: string; learnerId: string; db: TempDb["db"]; now: Date }) {
  const reservation = reserve({
    learnerId: input.learnerId,
    kind: "asrSeconds",
    requestId: `speech-stream:${input.sessionId}:block:0`,
    units: 10,
    maxCostMicros: 0,
    role: SPEECH_STREAM_ROLE,
  }, { db: input.db, now: input.now, config: getConfig() });
  return claimSpeechStreamDispatch(reservation, input.sessionId, {
    db: input.db, config: getConfig(), now: input.now, provider: "elevenlabs", model: "scribe_v3_live",
  });
}

beforeEach(() => vi.stubEnv("GLOSSY_MODEL_MOCK", "true"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(sendProviderRequest).mockReset();
});

describe("ElevenLabs batch transcription", () => {
  it("posts the recorded fixture shape with the xi-api-key header and trims the text", async () => {
    const audio = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x20, 0x30, 0x40]);
    vi.mocked(sendProviderRequest).mockResolvedValueOnce({ bodyText: JSON.stringify(BATCH_FIXTURE), latencyMs: 21 });

    const result = await elevenLabsTranscribe({ model: "scribe_v3", audio, purpose: "dictation" }, { apiKey: ELEVENLABS_FAKE_KEY, config });

    expect(sendProviderRequest).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(sendProviderRequest).mock.calls[0]!;
    expect(url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    const headers = new Headers(init.headers);
    expect(headers.get("xi-api-key")).toBe(ELEVENLABS_FAKE_KEY);
    expect(headers.has("authorization")).toBe(false);
    const form = init.body as FormData;
    expect(form.get("model_id")).toBe("scribe_v3");
    expect(form.get("file")).toBeInstanceOf(Blob);
    expect(result).toEqual({ text: "Hello from the recorded fixture.", durationMs: 3500, latencyMs: 21 });
  });

  it("maps a quota refusal to a fallback-eligible quota error", async () => {
    vi.mocked(sendProviderRequest).mockRejectedValueOnce(
      Object.assign(new Error("Unprocessable"), { status: 429, latencyMs: 7 }),
    );
    const error = await elevenLabsTranscribe(
      { model: "scribe_v3", audio: new Uint8Array([1, 2, 3, 4]), purpose: "dictation" }, { apiKey: ELEVENLABS_FAKE_KEY, config },
    ).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ModelQuotaError);
    expect((error as ModelQuotaError).provider).toBe("elevenlabs");
  });
});

describe("ElevenLabs realtime transcription", () => {
  it("streams partials, commits on end, and reports the committed text as final", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const now = new Date();
      const sessionId = "elevenlabs-realtime-fixture";
      const events: Array<{ type: string; transcript?: string; final?: boolean }> = [];
      // Created inside createSocket: an earlier creation would dispatch its
      // open event before the adapter listens.
      let socket!: FakeElevenLabsSocket;
      const connection = await openElevenLabsRealtimeSession({
        provider: "elevenlabs",
        model: "scribe_v3_live",
        fundingSource: "byok",
        sessionId,
        learnerId: learner.id,
        credential: ELEVENLABS_FAKE_KEY,
        audioEncoding: "PCM_16KHZ",
        initialClaim: claimFor({ sessionId, learnerId: learner.id, db: temp.db, now }),
        onEvent: (event) => { events.push(event); },
      }, {
        createSocket: (url) => {
          expect(url).toContain("wss://api.elevenlabs.io/v1/speech-to-text/realtime");
          expect(url).toContain("model_id=scribe_v3_live");
          expect(url).not.toContain("token=");
          socket = new FakeElevenLabsSocket([(self) => {
            self.receive({ message_type: "session_started", session_id: "sess-1", config: {} });
          }]);
          return socket;
        },
      });

      await connection.sendAudio(new Uint8Array(3200));
      const chunk = JSON.parse(socket.sent[0]!) as Record<string, unknown>;
      expect(chunk).toMatchObject({ message_type: "input_audio_chunk", commit: false, sample_rate: 16000 });
      expect(typeof chunk.audio_base_64).toBe("string");
      expect(String(chunk.audio_base_64).length).toBeGreaterThan(100);

      socket.receive({ message_type: "partial_transcript", text: "hello " });
      await new Promise((resolve) => setTimeout(resolve, 10));
      socket.receive({ message_type: "partial_transcript", text: "hello world" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await connection.endStream();
      expect(JSON.parse(socket.sent[socket.sent.length - 1]!)).toEqual({
        message_type: "input_audio_chunk", audio_base_64: "", commit: true, sample_rate: 16_000,
      });
      socket.receive({ message_type: "committed_transcript", text: "hello world" });
      await new Promise((resolve) => setTimeout(resolve, 10));

      const transcripts = events.filter((event) => event.type === "transcript");
      expect(transcripts.length).toBeGreaterThanOrEqual(2);
      expect(transcripts[transcripts.length - 1]).toEqual({
        type: "transcript", transcript: "hello world", final: true,
      });
      expect(transcripts.some((event) => event.final === false && event.transcript === "hello world")).toBe(true);
      connection.close();
    } finally { temp.cleanup(); }
  });

  it("reports a recorded in-band error as a rejected provider key", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const now = new Date();
      const sessionId = "elevenlabs-realtime-inband-refusal";
      const events: Array<{ type: string; reason?: string }> = [];
      let socket!: FakeElevenLabsSocket;
      await openElevenLabsRealtimeSession({
        provider: "elevenlabs",
        model: "scribe_v3_live",
        fundingSource: "byok",
        sessionId,
        learnerId: learner.id,
        credential: ELEVENLABS_FAKE_KEY,
        audioEncoding: "PCM_16KHZ",
        initialClaim: claimFor({ sessionId, learnerId: learner.id, db: temp.db, now }),
        onEvent: (event) => { events.push(event); },
      }, {
        createSocket: () => {
          socket = new FakeElevenLabsSocket([]);
          return socket;
        },
      });
      socket.receive({ message_type: "error", error: "invalid_api_key", message: "Unauthorized" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toEqual([
        { type: "failure", reason: "provider_key_rejected" },
        { type: "closed", code: 1000 },
      ]);
    } finally { temp.cleanup(); }
  });

  it("reports a recorded auth refusal as a rejected provider key", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const now = new Date();
      const sessionId = "elevenlabs-realtime-refused";
      const events: Array<{ type: string; reason?: string }> = [];
      const refused = (async () => {
        try {
          await openElevenLabsRealtimeSession({
            provider: "elevenlabs",
            model: "scribe_v3_live",
            fundingSource: "byok",
            sessionId,
            learnerId: learner.id,
            credential: ELEVENLABS_FAKE_KEY,
            audioEncoding: "PCM_16KHZ",
            initialClaim: claimFor({ sessionId, learnerId: learner.id, db: temp.db, now }),
            onEvent: (event) => { events.push(event); },
          }, {
            createSocket: () => new FakeElevenLabsSocket([], true),
          });
          return null;
        } catch (error) { return error; }
      })();
      const error = await refused;
      expect(error).toMatchObject({ status: 401 });
      expect(events).toEqual([{ type: "closed", code: 1000 }]);
    } finally { temp.cleanup(); }
  });
});

describe("ElevenLabs catalog, prices and key check", () => {
  it("lists ElevenLabs with both Scribe models and per-second prices", () => {
    expect(getProviderDescriptor("elevenlabs")).toMatchObject({
      name: "ElevenLabs",
      baseUrl: "https://api.elevenlabs.io/v1",
      enabled: true,
      verified: true,
      sourceUrl: "https://elevenlabs.io/docs/api-reference/speech-to-text/convert",
    });
    expect(getModelDescriptor("elevenlabs", "scribe_v3")).toMatchObject({
      tasks: ["Dictation"], features: ["after-stop"], verified: true,
    });
    expect(getModelDescriptor("elevenlabs", "scribe_v3_live")).toMatchObject({
      tasks: ["Dictation"], features: ["live"], verified: true,
    });
    expect(asrPrice("scribe_v3").usdPerMinute).toBeCloseTo(0.20 / 60, 12);
    expect(asrPrice("scribe_v3_live").usdPerMinute).toBeCloseTo(0.22 / 60, 12);
  });

  it("checks the key through the batch adapter in mock mode before saving it", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const options: HandlerOptions = { db: temp.db, secret: randomBytes(32) };
      vi.mocked(sendProviderRequest).mockResolvedValueOnce({
        bodyText: JSON.stringify(BATCH_FIXTURE), latencyMs: 21,
      });
      const result = await (await handleAddKey(put({ key: ELEVENLABS_FAKE_KEY }), learner, "elevenlabs", options)).json();
      expect(result).toEqual({ ok: true });
      const { readProviderKey } = await import("@/server/models/key-store");
      expect(readProviderKey(learner.id, "elevenlabs", options)).toBe(ELEVENLABS_FAKE_KEY);
      const [url] = vi.mocked(sendProviderRequest).mock.calls[0]!;
      expect(url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    } finally { temp.cleanup(); }
  });

  it("routes live dictation to Scribe v3 Live once the key is saved and selected", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const { saveProviderKey } = await import("@/server/models/key-store");
      const { defaultModelPreferences, saveModelPreferences } = await import("@/server/models/settings");
      const { liveDictationSelection } = await import("@/server/models/access");
      saveProviderKey(learner.id, "elevenlabs", ELEVENLABS_FAKE_KEY, {}, { db: temp.db });
      const preferences = defaultModelPreferences();
      preferences.tasks.dictation = { primary: { provider: "elevenlabs", model: "scribe_v3_live" } };
      saveModelPreferences(learner.id, preferences, { db: temp.db });
      expect(liveDictationSelection(learner.id, temp.db)).toEqual({
        provider: "elevenlabs",
        model: "scribe_v3_live",
        credential: ELEVENLABS_FAKE_KEY,
      });
      preferences.tasks.dictation = { primary: { provider: "elevenlabs", model: "scribe_v3" } };
      saveModelPreferences(learner.id, preferences, { db: temp.db });
      expect(liveDictationSelection(learner.id, temp.db)).toBeNull();
    } finally { temp.cleanup(); }
  });
});
