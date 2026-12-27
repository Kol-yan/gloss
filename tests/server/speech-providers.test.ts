// Speech requests against stand-ins that follow the providers' own pages: what
// they refuse, when they hang up, and which words they use for each reason.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve } from "@/server/budget";
import { claimSpeechStreamDispatch, SPEECH_STREAM_ROLE } from "@/server/budget/speech-stream";
import { getConfig } from "@/server/config";
import { saveProviderKey } from "@/server/models/key-store";
import * as mockProvider from "@/server/models/mock-provider";
import { MODEL_CATALOG } from "@/server/models/catalog";
import { handleTestKey } from "@/server/models/screen-handlers";
import { openSonioxRealtimeSession } from "@/server/models/soniox-realtime-asr";
import type { SpeechStreamProviderEvent, SpeechStreamProviderSocket } from "@/server/models/speech-stream-provider";
import { TEST_BYOK_KEY } from "./helpers/budgeted-model-call";
import { createTempDb, type TempDb } from "./helpers/db";

const SECRET = Buffer.alloc(32, 5);
let temp: TempDb;
let learner: ReturnType<typeof createByokSession>["learner"];

abstract class LiveService extends EventTarget implements SpeechStreamProviderSocket {
  readyState = 0;
  readonly bufferedAmount = 0;
  constructor(protected readonly refusal?: Record<string, unknown>) {
    super();
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }
  abstract send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code = 1000): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    const event = new Event("close");
    Object.defineProperty(event, "code", { value: code });
    this.dispatchEvent(event);
  }
  protected say(value: unknown): void {
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    queueMicrotask(() => this.dispatchEvent(event));
  }
}

// https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime:
// the client may send only audio chunks and key terms, and a chunk has four fields.
class ElevenLabsService extends LiveService {
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    const message = JSON.parse(String(data)) as Record<string, unknown>;
    if (this.refusal) return this.say(this.refusal);
    if (!["input_audio_chunk", "update_keyterms"].includes(String(message.message_type))) {
      return this.say({ message_type: "input_error", error: "Unknown message type" });
    }
    if (["audio_base_64", "commit", "sample_rate"].some((field) => message[field] === undefined)) {
      return this.say({ message_type: "input_error", error: "Missing field" });
    }
    if (message.commit === true) this.say({ message_type: "committed_transcript", text: "" });
  }
}

// https://docs.soniox.com/stt/rt/connection-keepalive: 20 silent seconds end the session.
class SonioxService extends LiveService {
  silence?: ReturnType<typeof setTimeout>;
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    clearTimeout(this.silence);
    this.silence = setTimeout(() => this.say({ error_code: 408, error_type: "request_timeout" }), 20_000);
    if (this.refusal && typeof data !== "string") return this.say(this.refusal);
    if (data === "") this.say({ tokens: [], finished: true });
  }
  override close(code?: number): void {
    clearTimeout(this.silence);
    super.close(code);
  }
}

const LIVE = { elevenlabs: "scribe_v3_live", soniox: "stt-rt-v6" } as const;
async function testLive(provider: keyof typeof LIVE, refusal?: Record<string, unknown>) {
  saveProviderKey(learner.id, provider, TEST_BYOK_KEY, {}, { db: temp.db, secret: SECRET });
  return await (await handleTestKey(learner, provider, { db: temp.db, secret: SECRET,
    realtimeSocketFactory: () => provider === "soniox" ? new SonioxService(refusal) : new ElevenLabsService(refusal),
  }, LIVE[provider])).json() as { ok: boolean; message?: string };
}

beforeEach(() => {
  temp = createTempDb();
  learner = createByokSession({ db: temp.db }).learner;
  vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  temp.cleanup();
});

describe("live speech", () => {
  it.each(["elevenlabs", "soniox"] as const)("%s finishes a session with the messages its page allows", async (provider) => {
    expect(await testLive(provider)).toEqual({ ok: true });
  });

  it.each([
    ["elevenlabs", { message_type: "auth_error", error: "x" }, "That key did not work."],
    ["elevenlabs", { message_type: "quota_exceeded", error: "x" }, "This provider has no credit available."],
    ["elevenlabs", { message_type: "unaccepted_terms", error: "x" }, "This key cannot access the model."],
    ["elevenlabs", { message_type: "rate_limited", error: "x" }, "This provider is getting too many requests from this key."],
    ["elevenlabs", { message_type: "transcriber_error", error: "x" }, "This provider is unreachable right now."],
    ["elevenlabs", { message_type: "resource_exhausted", error: "x" }, "This provider is unreachable right now."],
    ["soniox", { error_code: 401, error_type: "unauthenticated" }, "That key did not work."],
    ["soniox", { error_code: 402, error_type: "organization_balance_exhausted" }, "This provider has no credit available."],
    ["soniox", { error_code: 403, error_type: "permission_denied" }, "This key cannot access the model."],
    ["soniox", { error_code: 429, error_type: "limit_exceeded" }, "This provider is getting too many requests from this key."],
    ["soniox", { error_code: 400, error_type: "model_not_available" }, "This key cannot access the model."],
    ["soniox", { error_code: 503, error_type: "service_unavailable" }, "This provider is unreachable right now."],
  ] as const)("%s %j is named to the person", async (provider, refusal, message) => {
    expect(await testLive(provider, refusal)).toEqual({ ok: false, message });
  });

  it("keeps a Soniox session alive while the person says nothing", async () => {
    const now = new Date();
    const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", requestId: "speech-stream:quiet:block:0", units: 10,
      maxCostMicros: 0, role: SPEECH_STREAM_ROLE }, { db: temp.db, now, config: getConfig() });
    const initialClaim = claimSpeechStreamDispatch(reservation, "quiet",
      { db: temp.db, config: getConfig(), now, provider: "soniox", model: "stt-rt-v6" });
    vi.useFakeTimers();
    const events: SpeechStreamProviderEvent[] = [];
    const connection = await openSonioxRealtimeSession({ provider: "soniox", model: "stt-rt-v6", fundingSource: "byok",
      sessionId: "quiet", learnerId: learner.id, credential: TEST_BYOK_KEY, audioEncoding: "PCM_16KHZ", initialClaim,
      onEvent: (event) => { events.push(event); } }, { createSocket: () => new SonioxService() });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(events).toEqual([]);
    connection.close();
  });
});

describe("recorded speech", () => {
  const recorded = MODEL_CATALOG.filter((model) => model.features.includes("after-stop"));
  it.each(recorded.map((model) => [model.provider, model.model] as const))("%s %s takes the key test", async (provider, model) => {
    saveProviderKey(learner.id, provider, TEST_BYOK_KEY, {}, { db: temp.db, secret: SECRET });
    expect(await (await handleTestKey(learner, provider, { db: temp.db, secret: SECRET }, model)).json()).toEqual({ ok: true });
  });

  it("waits for a Soniox job through every unfinished status", async () => {
    const real = mockProvider.mockProviderFetch;
    const statuses = ["downloading", "transcribing", "processing", "completed"];
    vi.spyOn(mockProvider, "mockProviderFetch").mockImplementation(async (url, init) =>
      url.endsWith("/v1/transcriptions/mock-transcription") && init?.method === "GET"
        ? Response.json({ id: "mock-transcription", status: statuses.shift() }) : real(url, init));
    saveProviderKey(learner.id, "soniox", TEST_BYOK_KEY, {}, { db: temp.db, secret: SECRET });
    expect(await (await handleTestKey(learner, "soniox", { db: temp.db, secret: SECRET }, "stt-async-v6")).json()).toEqual({ ok: true });
    expect(statuses).toEqual([]);
  });
});
