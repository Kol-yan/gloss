import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { installAfterResponseForTests, type AfterResponseTask } from "@/server/after-response";
import { getSessionCookieName } from "@/server/auth/sessions";
import { createByokSession, endSession, switchSessionToByok } from "@/server/auth/byok";
import { hashToken } from "@/server/auth/tokens";
import { setAiEnabled, reserve } from "@/server/budget";
import { claimSpeechStreamDispatch, SPEECH_STREAM_ROLE } from "@/server/budget/speech-stream";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { getConfig } from "@/server/config";
import { readDailyModelUsage, readMonthlyRoleModelUsage } from "@/server/usage/counter";
import {
  installSpeechStreamTestRuntime,
  resetSpeechStreamRegistry,
  sweepSpeechStreamSessions,
} from "@/server/dictation/stream";
import type { MetaRealtimeSocket } from "@/server/models/meta-realtime-asr";
import type {
  SpeechStreamProviderConnection,
  SpeechStreamProviderOpenInput,
  SpeechStreamProviderSelection,
  SpeechStreamProviderSocket,
} from "@/server/models/speech-stream-provider";
import { SpeechStreamStartRequest } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as startRoute } from "@/app/api/speech/stream/route";
import { POST as audioRoute } from "@/app/api/speech/stream/[sessionId]/audio/route";
import { GET as eventsRoute } from "@/app/api/speech/stream/[sessionId]/events/route";
import { POST as stopRoute } from "@/app/api/speech/stream/[sessionId]/stop/route";
import { POST as cancelRoute } from "@/app/api/speech/stream/[sessionId]/cancel/route";
import { db, fetchMock, installApp, login, seedExpression, session } from "./helpers/app";
import { metaRealtimeSpeechProvider, openMetaRealtimeSession } from "@/server/models/meta-realtime-asr";
import { vercelRealtimeSpeechProvider } from "@/server/models/vercel-realtime-asr";
import { sonioxRealtimeSpeechProvider } from "@/server/models/soniox-realtime-asr";
import { ModelHttpError } from "@/server/models/errors";

installApp();

type Sent = string | Uint8Array;
interface SocketPlan {
  closeCode?: number;
  finalText?: string;
  sendFinalOnEnd?: boolean;
  closeOnEnd?: boolean;
  onAudio?: (socket: FakeMetaSocket) => void;
}

class FakeMetaSocket extends EventTarget implements MetaRealtimeSocket {
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: Sent[] = [];
  readonly sessionId: string;

  constructor(url: string, private readonly plan: SocketPlan) {
    super();
    this.sessionId = new URL(url).searchParams.get("sessionId") ?? "";
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    if (typeof data !== "string") {
      const bytes = data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      this.sent.push(bytes.slice());
      this.plan.onAudio?.(this);
      return;
    }

    this.sent.push(data);
    const message = JSON.parse(data) as Record<string, unknown>;
    if (message.type === "endStream") {
      if (this.plan.sendFinalOnEnd !== false) {
        this.message({ type: "unrecognized-provider-event" });
        this.message({ type: "transcript", transcript: "we need to move", final: false });
        this.message({ type: "transcript", transcript: "we need to move the meeting", final: false });
        this.message({
          type: "transcript",
          transcript: this.plan.finalText ?? "we need to move the meeting",
          final: true,
        });
        this.message({ type: "transcript", transcript: "duplicate final", final: true });
      }
      if (this.plan.closeOnEnd !== false) setTimeout(() => this.close(this.plan.closeCode ?? 1000), 0);
      return;
    }
    if (message.authorization && message.audioEncoding) this.message({ sessionId: this.sessionId });
  }

  emitProviderEvent(value: unknown): void {
    this.message(value);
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

const defaultPlan: SocketPlan = {};
let plan: SocketPlan;
let sockets: FakeMetaSocket[];

// Fake AI Gateway transcription WebSocket for the real Vercel realtime
// adapter. The server side of the protocol is documented in
// node_modules/@ai-sdk/provider-utils (envelope rules above
// parseTranscriptionStreamPart): every server frame is one JSON-serialized
// transcription part, the audio end is a
// "transcription-stream.audio-done" text frame, and the server closes with
// code 1000 after the "finish" part.
const MAI_FIRST_PHRASE = "The first sentence.";
const MAI_SECOND_DELTA_1 = "The second ";
const MAI_SECOND_DELTA_2 = "sentence!";
const MAI_SECOND_PHRASE = "The second sentence!";
const MAI_COMPLETE_TRANSCRIPT = `${MAI_FIRST_PHRASE} ${MAI_SECOND_PHRASE}`;

class FakeMaiGatewaySocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: Event) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  readonly sent: unknown[] = [];
  private audioFrames = 0;
  private closed = false;

  constructor(private readonly errorStatus?: number) {
    super();
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.emit("open", new Event("open"));
      this.onopen?.();
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(data);
    if (typeof data !== "string") {
      if (this.errorStatus !== undefined) {
        setTimeout(() => this.emitText({
          type: "error",
          error: { statusCode: this.errorStatus, message: "raw provider response" },
        }), 0);
        return;
      }
      this.audioFrames += 1;
      const frames = this.audioFrames;
      setTimeout(() => {
        if (frames === 1) this.emitText({ type: "transcript-final", text: MAI_FIRST_PHRASE });
        if (frames === 2) {
          this.emitText({ type: "transcript-delta", id: "segment-2", delta: MAI_SECOND_DELTA_1 });
          this.emitText({ type: "transcript-delta", id: "segment-2", delta: MAI_SECOND_DELTA_2 });
        }
      }, 0);
      return;
    }
    const message = JSON.parse(data) as Record<string, unknown>;
    if (message.type === "transcription-stream.audio-done") {
      setTimeout(() => {
        this.emitText({ type: "finish", text: MAI_COMPLETE_TRANSCRIPT, segments: [] });
        this.close(1000);
      }, 0);
    }
  }

  close(code = 1000): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    const event = new Event("close");
    Object.defineProperty(event, "code", { value: code });
    this.emit("close", event);
    this.onclose?.({ code });
  }

  private emitText(value: unknown): void {
    if (this.closed) return;
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    this.dispatchEvent(event);
    this.onmessage?.(event);
  }

  private emit(_type: string, event: Event): void {
    this.dispatchEvent(event);
  }
}

class RefusedSonioxSocket extends EventTarget implements SpeechStreamProviderSocket {
  readyState = 0;
  bufferedAmount = 0;

  constructor(private readonly refuseOnOpen: boolean) {
    super();
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.refuseOnOpen !== (typeof data === "string")) return;
    queueMicrotask(() => {
      const event = new Event("message");
      Object.defineProperty(event, "data", {
        value: JSON.stringify({ error_code: 401, error_type: "unauthorized", error_message: "raw provider response" }),
      });
      this.dispatchEvent(event);
    });
  }

  close(code = 1000): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    const event = new Event("close");
    Object.defineProperty(event, "code", { value: code });
    this.dispatchEvent(event);
  }
}
let mono: number;
let liveProviderCalls: Array<{
  selection: SpeechStreamProviderSelection;
  input: SpeechStreamProviderOpenInput;
  connection: SpeechStreamProviderConnection;
}>;
type FinalCleaner = NonNullable<Parameters<typeof installSpeechStreamTestRuntime>[0]["cleanFinal"]>;
let cleanFinal: Mock<FinalCleaner>;

beforeEach(() => {
  plan = { ...defaultPlan };
  sockets = [];
  liveProviderCalls = [];
  mono = 0;
  cleanFinal = vi.fn(async () => "We need to move the meeting.");
  installSpeechStreamTestRuntime({
    createSocket: (url) => {
      const socket = new FakeMetaSocket(url, plan);
      sockets.push(socket);
      return socket;
    },
    openProvider: async (selection, input) => {
      const connection: SpeechStreamProviderConnection = {
        extendCoverage: () => undefined,
        sendAudio: async () => input.onEvent({
          type: "transcript",
          transcript: `${selection.provider} partial while recording`,
          final: false,
        }),
        endStream: async () => {
          input.onEvent({ type: "transcript", transcript: `${selection.provider} final transcript`, final: true });
          input.onEvent({ type: "closed", code: 1000 });
        },
        close: () => undefined,
      };
      liveProviderCalls.push({ selection, input, connection });
      return connection;
    },
    monotonicNow: () => mono,
    cleanFinal: (learnerId, transcript, deps) => cleanFinal(learnerId, transcript, deps),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  installAfterResponseForTests();
  resetSpeechStreamRegistry();
});

const startInput = (overrides: Partial<SpeechStreamStartRequest> = {}) => ({
  recordingId: crypto.randomUUID(),
  audioEncoding: "PCM_16KHZ" as const,
  maxDurationSeconds: 300 as const,
  ...overrides,
});

const cookieHeader = (value = session.cookie): Record<string, string> => {
  if (!value) return {};
  const name = getSessionCookieName(undefined, "localhost:3000");
  return { cookie: `${name}=${encodeURIComponent(value)}` };
};

function saveDictationChoice(learnerId: string, provider: string, model: string): void {
  const preferences = defaultModelPreferences();
  preferences.tasks.dictation = { primary: { provider, model } };
  saveModelPreferences(learnerId, preferences, { db: db() });
}

async function start(body: unknown = startInput(), headers: Record<string, string> = cookieHeader()) {
  const encoded = JSON.stringify(body);
  return startRoute(new Request("http://localhost:3000/api/speech/stream", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "content-length": String(Buffer.byteLength(encoded)) },
    body: encoded,
  }));
}

async function sendAudio(sessionId: string, sequence: number, bytes: Uint8Array, headers = cookieHeader()) {
  const body = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(body).set(bytes);
  return audioRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/audio`, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/octet-stream",
      "content-length": String(bytes.byteLength),
      "x-audio-sequence": String(sequence),
    },
    body,
  }), { params: Promise.resolve({ sessionId }) });
}

async function stop(sessionId: string, lastAudioSequence: number, headers = cookieHeader()) {
  const body = JSON.stringify({ lastAudioSequence });
  return stopRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/stop`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
    body,
  }), { params: Promise.resolve({ sessionId }) });
}

async function cancel(sessionId: string, headers = cookieHeader()) {
  return cancelRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/cancel`, {
    method: "POST",
    headers,
  }), { params: Promise.resolve({ sessionId }) });
}

async function poll(sessionId: string, after = 0, headers = cookieHeader()) {
  return eventsRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/events?after=${after}&waitMs=0`, {
    headers,
  }), { params: Promise.resolve({ sessionId }) });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 750): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the speech stream");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function reservationRows(learnerId: string) {
  return db().prepare(
    `SELECT role, units, status, max_cost_micros, actual_cost_micros
     FROM usage_reservations WHERE learner_id = ? AND role = 'dictation_stream_asr'
     ORDER BY created_at, request_id`,
  ).all(learnerId);
}

describe("realtime speech stream bridge", () => {
  it("uses the documented server-only handshake and records its durable initial claim before connecting", async () => {
    const { learner } = login();
    const response = await start(startInput({ audioEncoding: "PCM_24KHZ", maxDurationSeconds: 1800 }));
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result).toMatchObject({ audioEncoding: "PCM_24KHZ", maxDurationSeconds: 1800 });
    expect(JSON.stringify(result)).not.toContain(process.env.META_API_KEY);
    expect(sockets).toHaveLength(1);

    const handshake = JSON.parse(sockets[0]!.sent[0] as string);
    expect(handshake).toEqual({
      authorization: { accessToken: `Bearer ${process.env.META_API_KEY}` },
      audioEncoding: "PCM_24KHZ",
      model: "muse-voice-transcribe-1.0",
      mode: "PUSH_TO_TALK",
      partialMode: "CUMULATIVE",
      emitAudioProgress: false,
    });
    expect(db().prepare("SELECT COUNT(*) AS count FROM budget_dispatches").get()).toMatchObject({ count: 1 });
    expect(reservationRows(learner.id)).toEqual([
      expect.objectContaining({ role: "dictation_stream_asr", units: 10, status: "reserved", max_cost_micros: 625 }),
    ]);
    expect(sockets[0]!.sessionId).toBe(result.sessionId);
  });

  it("rejects anonymous, BYOK and disabled-AI starts before reserving or opening a socket", async () => {
    const anonymous = await start(startInput(), {});
    expect(anonymous.status).toBe(401);

    const byok = await import("@/server/auth/byok");
    const visitor = byok.createByokSession({ db: db() });
    session.cookie = visitor.sessionToken;
    const byokResponse = await start();
    expect(byokResponse.status).toBe(409);

    const hosted = login();
    setAiEnabled(false, { db: db() });
    const disabledResponse = await start();
    expect(disabledResponse.status).toBe(503);
    expect(sockets).toHaveLength(0);
    expect(db().prepare("SELECT COUNT(*) AS count FROM usage_reservations WHERE learner_id = ?").get(hosted.learner.id))
      .toMatchObject({ count: 0 });
  });

  it("edits a live own-key transcript with the Writing model", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-live-test-credential", {}, { db: db() });
    saveProviderKey(byok.learner.id, "groq", "groq-writing-test-credential", {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation.primary = { provider: "soniox", model: "stt-rt-v6" };
    preferences.tasks.writing.primary = { provider: "groq", model: "openai/gpt-oss-20b" };
    saveModelPreferences(byok.learner.id, preferences, { db: db() });
    const rawText = "we should leave before sunset";
    const text = "We should leave before sunset.";
    installSpeechStreamTestRuntime({
      openProvider: async (_selection, input) => ({
        extendCoverage() {},
        async sendAudio() {},
        async endStream() {
          input.onEvent({ type: "transcript", transcript: rawText, final: true });
          input.onEvent({ type: "closed", code: 1000 });
        },
        close() {},
      }),
    });
    fetchMock.mockResolvedValueOnce(Response.json({
      choices: [{ message: { content: JSON.stringify({ text }) } }],
    }));
    const response = await start();
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();
    expect((await sendAudio(sessionId, 0, new Uint8Array(3_200))).status).toBe(202);
    expect((await stop(sessionId, 0)).status).toBe(202);
    await vi.waitFor(async () => {
      const { events } = await (await poll(sessionId)).json();
      expect(events.at(-1)?.type).toBe("Final");
    });
    const { events } = await (await poll(sessionId)).json();
    expect(events.at(-1)).toMatchObject({ type: "Final", text, rawText, cleaned: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.groq.com/openai/v1/chat/completions");
  });

  it.each([
    { provider: "soniox", model: "stt-rt-v6", key: "soniox-live-test-credential-123456789" },
    { provider: "vercel", model: "microsoft/mai-transcribe-2-streaming", key: "vercel-live-test-credential-123456789" },
  ])("starts live dictation with the saved $provider key and $model selection", async ({ provider, model, key }) => {
    const { learner, sessionToken } = createByokSession({ db: db() });
    session.cookie = sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(learner.id, provider, key, {}, { db: db() });
    saveDictationChoice(learner.id, provider, model);

    const response = await start();
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(JSON.stringify(result)).not.toContain(key);
    expect(liveProviderCalls).toHaveLength(1);
    expect(liveProviderCalls[0]!.selection).toMatchObject({ provider, model, credential: key });
    expect(liveProviderCalls[0]!.input.credential).toBe(key);
    expect((await sendAudio(result.sessionId, 0, new Uint8Array(3_200))).status).toBe(202);
    const eventResponse = await poll(result.sessionId);
    expect(eventResponse.status).toBe(200);
    const events = await eventResponse.json();
    expect(events.events).toContainEqual(expect.objectContaining({
      type: "Partial",
      text: `${provider} partial while recording`,
    }));
    expect(events.events.some((event: { type: string }) => event.type === "Final")).toBe(false);
  });

  it.each([
    ["soniox", "stt-rt-v6", 401],
    ["soniox", "stt-rt-v6", 403],
    ["vercel", "microsoft/mai-transcribe-2-streaming", 401],
    ["vercel", "microsoft/mai-transcribe-2-streaming", 403],
  ] as const)("shows key guidance when the %s live provider refuses a saved key with HTTP %i", async (provider, model, status) => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, provider, `${provider}-live-test-credential-123456789`, {}, { db: db() });
    saveDictationChoice(byok.learner.id, provider, model);
    installSpeechStreamTestRuntime({
      openProvider: async () => { throw new ModelHttpError(status, 10); },
    });

    const response = await start();
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      type: "Error",
      code: "provider_key_rejected",
      message: "Check the provider key in gloss Settings, Providers.",
    });
    expect(JSON.stringify(body)).not.toContain("raw provider response");
  });

  it("keeps a Soniox auth refusal from its provider event as safe setup guidance", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-live-test-credential-123456789", {}, { db: db() });
    saveDictationChoice(byok.learner.id, "soniox", "stt-rt-v6");
    installSpeechStreamTestRuntime({
      openProvider: (_selection, input) => sonioxRealtimeSpeechProvider.open(input, {
        createSocket: () => new RefusedSonioxSocket(true),
      }),
    });

    const response = await start();
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      type: "Error",
      code: "provider_key_rejected",
      message: "Check the provider key in gloss Settings, Providers.",
    });
    expect(JSON.stringify(body)).not.toContain("raw provider response");
  });

  it("keeps a delayed Soniox key refusal on the live event path", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-live-test-credential-123456789", {}, { db: db() });
    saveDictationChoice(byok.learner.id, "soniox", "stt-rt-v6");
    installSpeechStreamTestRuntime({
      openProvider: (_selection, input) => sonioxRealtimeSpeechProvider.open(input, {
        createSocket: () => new RefusedSonioxSocket(false),
      }),
    });

    const response = await start();
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();
    expect((await sendAudio(sessionId, 0, new Uint8Array(3_200))).status).toBe(202);
    await waitFor(() => reservationRows(byok.learner.id).some((row) => row.status === "settled"));

    const events = await (await poll(sessionId)).json();
    expect(events.events.at(-1)).toMatchObject({
      type: "Error",
      code: "provider_key_rejected",
      message: "Check the provider key in gloss Settings, Providers.",
    });
    expect(JSON.stringify(events)).not.toContain("raw provider response");
  });

  it("keeps a Vercel streaming auth error on the live event path", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "vercel", "vercel-live-test-credential-123456789", {}, { db: db() });
    saveDictationChoice(byok.learner.id, "vercel", "microsoft/mai-transcribe-2-streaming");
    installSpeechStreamTestRuntime({
      openProvider: (_selection, input) => vercelRealtimeSpeechProvider.open(input, {
        createSocket: () => new FakeMaiGatewaySocket(401),
      }),
    });

    const response = await start();
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();
    expect((await sendAudio(sessionId, 0, new Uint8Array(3_200))).status).toBe(202);
    await waitFor(() => reservationRows(byok.learner.id).some((row) => row.status === "settled"));

    const events = await (await poll(sessionId)).json();
    expect(events.events.at(-1)).toMatchObject({
      type: "Error",
      code: "provider_key_rejected",
      message: "Check the provider key in gloss Settings, Providers.",
    });
    expect(JSON.stringify(events)).not.toContain("raw provider response");
  });

  it("keeps MAI speech after the first finalized segment", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    cleanFinal.mockResolvedValue(MAI_COMPLETE_TRANSCRIPT);
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "vercel", "vercel-live-test-credential-123456789", {}, { db: db() });
    saveDictationChoice(byok.learner.id, "vercel", "microsoft/mai-transcribe-2-streaming");
    const gatewaySockets: FakeMaiGatewaySocket[] = [];
    installSpeechStreamTestRuntime({
      createSocket: (url) => {
        const socket = new FakeMetaSocket(url, plan);
        sockets.push(socket);
        return socket;
      },
      openProvider: (_selection, input) =>
        vercelRealtimeSpeechProvider.open(input, {
          createSocket: function () {
            const socket = new FakeMaiGatewaySocket();
            gatewaySockets.push(socket);
            return socket;
          },
        }),
      monotonicNow: () => mono,
      cleanFinal: (learnerId, transcript, deps) => cleanFinal(learnerId, transcript, deps),
    });

    const response = await start();
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();
    expect(gatewaySockets).toHaveLength(1);

    mono = 1_000;
    expect((await sendAudio(sessionId, 0, new Uint8Array(1024))).status).toBe(202);
    expect((await sendAudio(sessionId, 1, new Uint8Array(1024))).status).toBe(202);

    const pollDeadline = Date.now() + 2_000;
    let partials: string[] = [];
    for (;;) {
      const events = await (await poll(sessionId)).json();
      partials = (events.events ?? [])
        .filter((event: { type: string }) => event.type === "Partial")
        .map((event: { text: string }) => event.text);
      if (partials.some((text) => text.includes("second sentence")) || Date.now() > pollDeadline) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const lastPoll = await (await poll(sessionId)).json();
    partials = (lastPoll.events ?? [])
      .filter((event: { type: string }) => event.type === "Partial")
      .map((event: { text: string }) => event.text);
    expect(partials.at(-1)).toBe(MAI_COMPLETE_TRANSCRIPT);
    expect(lastPoll.events.some((event: { type: string }) => event.type === "Final")).toBe(false);

    expect((await stop(sessionId, 1)).status).toBe(202);
    await waitFor(() => reservationRows(byok.learner.id).some((row) => row.status === "settled"));
    const completed = await (await poll(sessionId)).json();
    const finals = (completed.events ?? []).filter((event: { type: string }) => event.type === "Final");
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ rawText: MAI_COMPLETE_TRANSCRIPT });
    expect(finals[0].text).toBe(MAI_COMPLETE_TRANSCRIPT);
  });

  it("streams Muse Voice live with the person's own Meta key", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "meta", "meta-live-test-credential-123456789", {}, { db: db() });
    saveDictationChoice(byok.learner.id, "meta", "muse-voice-transcribe-1.0");
    installSpeechStreamTestRuntime({
      openProvider: (_selection, input) => metaRealtimeSpeechProvider.open(input, {
        createSocket: (url) => {
          const socket = new FakeMetaSocket(url, plan);
          sockets.push(socket);
          return socket;
        },
      }),
    });

    const response = await start();

    expect(response.status).toBe(201);
    const { sessionId } = await response.json();
    expect((await sendAudio(sessionId, 0, new Uint8Array(1024))).status).toBe(202);
    await waitFor(() => sockets.length === 1);
    expect(db().prepare("SELECT funding_source, max_cost_micros FROM usage_reservations WHERE learner_id = ?").get(byok.learner.id))
      .toMatchObject({ funding_source: "byok", max_cost_micros: 0 });
  });

  it("can stream every model the catalog calls live", async () => {
    const { MODEL_CATALOG } = await import("@/server/models/catalog");
    const { liveDictationSelection } = await import("@/server/models/access");
    const { saveProviderKey } = await import("@/server/models/key-store");
    const { learner } = createByokSession({ db: db() });
    const live = MODEL_CATALOG.filter((model) => model.tasks.includes("Dictation") && model.features.includes("live"));
    expect(live.length).toBeGreaterThan(3);
    for (const { provider, model } of live) {
      saveProviderKey(learner.id, provider, `${provider}-live-test-credential-123456789`, {}, { db: db() });
      saveDictationChoice(learner.id, provider, model);
      expect(liveDictationSelection(learner.id, db()), `${provider} ${model}`).toMatchObject({ provider, model });
    }
  });

  it("keeps after-stop models on the batch transcription path", async () => {
    const { learner, sessionToken } = createByokSession({ db: db() });
    session.cookie = sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(learner.id, "soniox", "soniox-after-stop-test-credential-123456789", {}, { db: db() });
    saveDictationChoice(learner.id, "soniox", "stt-async-v6");

    const response = await start();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "batch_transcription_required" });
  });

  it("keeps the asked duration and binds all operations to both learner and exact session cookie", async () => {
    const own = login();
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    expect(response.status).toBe(201);
    const stream = await response.json();
    expect(stream.maxDurationSeconds).toBe(1800);

    const foreign = login();
    const wrongLearner = await poll(stream.sessionId, 0);
    expect(wrongLearner.status).toBe(404);
    session.cookie = own.sessionToken;
    const otherCookie = cookieHeader(foreign.sessionToken);
    expect((await poll(stream.sessionId, 0, otherCookie)).status).toBe(404);
    expect((await poll(stream.sessionId, 0, {})).status).toBe(401);
    // Reading events also counts the dictated words, so another site may not start that read.
    expect((await poll(stream.sessionId, 0, { ...cookieHeader(), origin: "https://attacker.example" })).status).toBe(403);
  });

  it("rejects oversized, out-of-order and over-paced PCM without forwarding the offending frame", async () => {
    const { learner } = login();
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    const oversized = await sendAudio(sessionId, 0, new Uint8Array(16 * 1024 + 2));
    expect(oversized.status).toBe(413);

    const outOfOrder = await sendAudio(sessionId, 1, new Uint8Array(1024));
    expect(outOfOrder.status).toBe(409);
    expect(sockets[0]!.sent.filter((item) => typeof item !== "string")).toHaveLength(0);

    for (let sequence = 0; sequence < 3; sequence++) {
      const accepted = await sendAudio(sessionId, sequence, new Uint8Array(16 * 1024));
      expect(accepted.status).toBe(202);
    }
    const tooFast = await sendAudio(sessionId, 3, new Uint8Array(16 * 1024));
    expect(tooFast.status).toBe(429);
    expect(sockets[0]!.sent.filter((item) => typeof item !== "string")).toHaveLength(3);
    expect(reservationRows(learner.id)).toEqual([
      expect.objectContaining({ units: 10, status: "unknown", max_cost_micros: 625 }),
    ]);
  });

  // Hosted pacing stays explicitly covered by the over-paced test above; the
  // first test below is the BYOK contrast. All calls go through the real
  // routes + test runtime mock.

  it("accepts more than two seconds of prebuffered audio on the BYOK path", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-prebuffer-test-credential-123456789", {}, { db: db() });
    saveDictationChoice(byok.learner.id, "soniox", "stt-rt-v6");

    const response = await start();
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();
    expect(liveProviderCalls).toMatchObject([{ selection: { provider: "soniox", model: "stt-rt-v6" } }]);

    // mono stays at 0: eight 0.5-second frames are 4 seconds of audio with no
    // elapsed wall time, far beyond the hosted 2-second lead. On the BYOK path
    // every frame must still be accepted and forwarded.
    for (let sequence = 0; sequence < 8; sequence += 1) {
      expect((await sendAudio(sessionId, sequence, new Uint8Array(16_000))).status).toBe(202);
    }
    expect((await stop(sessionId, 7)).status).toBe(202);
  });

  async function saveLivePrimaryAndFallback(learnerId: string) {
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(learnerId, "soniox", "soniox-fallback-test-credential-123456789", {}, { db: db() });
    saveProviderKey(learnerId, "vercel", "vercel-fallback-test-credential-123456789", {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation = {
      primary: { provider: "soniox", model: "stt-rt-v6" },
      fallback: { provider: "vercel", model: "microsoft/mai-transcribe-2-streaming" },
    };
    saveModelPreferences(learnerId, preferences, { db: db() });
  }

  it("opens the saved live fallback when the start asks for the fallback route", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    await saveLivePrimaryAndFallback(byok.learner.id);

    // The replay of a saved recording chooses the fallback explicitly; the
    // default start (next test) still picks the primary. An automatic fallback
    // when the primary refuses to open is deliberately not asserted here.
    const response = await start({ ...startInput(), speechRoute: "fallback" });
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();
    expect(liveProviderCalls).toHaveLength(1);
    expect(liveProviderCalls[0]!.selection).toMatchObject({
      provider: "vercel",
      model: "microsoft/mai-transcribe-2-streaming",
    });
    expect((await sendAudio(sessionId, 0, new Uint8Array(1024))).status).toBe(202);
  });

  it("opens the primary model when the start does not name a route", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    await saveLivePrimaryAndFallback(byok.learner.id);

    const response = await start();
    expect(response.status).toBe(201);
    expect(liveProviderCalls).toHaveLength(1);
    expect(liveProviderCalls[0]!.selection).toMatchObject({ provider: "soniox", model: "stt-rt-v6" });
  });

  it("refuses the fallback route when the saved fallback is not a live model", async () => {
    // A batch-only fallback cannot open a live stream: the existing
    // batch_transcription_required refusal is the contract.
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-batch-fallback-credential-123456789", {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation = {
      primary: { provider: "soniox", model: "stt-rt-v6" },
      fallback: { provider: "groq", model: "whisper-large-v3-turbo" },
    };
    saveModelPreferences(byok.learner.id, preferences, { db: db() });

    const response = await start({ ...startInput(), speechRoute: "fallback" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "batch_transcription_required" });
    expect(liveProviderCalls).toHaveLength(0);
  });

  it("extends by one 10-second reservation before sending audio beyond the first block", async () => {
    const { learner } = login();
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    for (let sequence = 0; sequence < 22; sequence++) {
      mono += 512;
      expect((await sendAudio(sessionId, sequence, new Uint8Array(16 * 1024))).status).toBe(202);
    }
    expect(reservationRows(learner.id)).toEqual([
      expect.objectContaining({ units: 10, status: "reserved", max_cost_micros: 625 }),
      expect.objectContaining({ units: 10, status: "reserved", max_cost_micros: 625 }),
    ]);
    expect(db().prepare(
      `SELECT COUNT(*) AS count FROM budget_dispatches d
       JOIN usage_reservations r ON r.id = d.reservation_id WHERE r.learner_id = ?`,
    ).get(learner.id)).toMatchObject({ count: 2 });

    expect((await stop(sessionId, 21)).status).toBe(202);
    await waitFor(() => sockets[0]!.readyState === 3);
    await waitFor(() => reservationRows(learner.id).every((row) => row.status === "settled"));
    expect(sockets[0]!.sent.at(-1)).toBe(JSON.stringify({ type: "endStream" }));
  });

  it("drains a named last sequence before sending endStream", async () => {
    const { learner } = login();
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    mono = 2_000;
    expect((await sendAudio(sessionId, 0, new Uint8Array(1024))).status).toBe(202);
    const stopping = stop(sessionId, 1);
    await Promise.resolve();
    expect((await sendAudio(sessionId, 1, new Uint8Array(1024))).status).toBe(202);
    expect((await stopping).status).toBe(202);
    await waitFor(() => sockets[0]!.readyState === 3);
    const audioIndexes = sockets[0]!.sent.flatMap((item, index) => typeof item === "string" ? [] : [index]);
    const endIndex = sockets[0]!.sent.findIndex((item) => item === JSON.stringify({ type: "endStream" }));
    expect(audioIndexes).toHaveLength(2);
    expect(endIndex).toBeGreaterThan(audioIndexes[1]!);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "settled"));
  });

  it("accepts the last frame at the exact duration ceiling and finalizes it after a delayed stop", async () => {
    const { learner } = login();
    const response = await start(startInput());
    const { sessionId, maxDurationSeconds } = await response.json();
    expect(maxDurationSeconds).toBe(300);

    // Half a second of sound in every frame.
    for (let index = 0; index < 600; index += 1) {
      mono = (index + 1) * 500;
      expect((await sendAudio(sessionId, index, new Uint8Array(16_000))).status).toBe(202);
    }
    expect((await sendAudio(sessionId, 600, new Uint8Array(2))).status).toBe(409);
    await waitFor(() => sockets[0]!.readyState === 3);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "settled"));
    const events = await (await poll(sessionId)).json();
    expect(events.events.at(-1)).toMatchObject({ type: "Final", durationSeconds: 300 });
    expect(cleanFinal).toHaveBeenCalledTimes(1);
    // The sound was paid for in blocks of ten seconds, none of them twice.
    expect(reservationRows(learner.id)).toHaveLength(30);
  });

  it("coalesces cumulative partials, ignores unknown events and delivers one cleaned final after normal close", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    plan.onAudio = (socket) => {
      socket.emitProviderEvent({ type: "transcript", transcript: "we need to move", final: false });
      socket.emitProviderEvent({ type: "transcript", transcript: "we need to move the meeting", final: false });
    };
    const { learner } = login();
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    mono = 1_000;
    expect((await sendAudio(sessionId, 0, new Uint8Array(1024))).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const partials = await (await poll(sessionId, 1)).json();
    expect(partials.events.filter((event: { type: string }) => event.type === "Partial")).toEqual([
      expect.objectContaining({ text: "we need to move the meeting" }),
    ]);
    expect((await stop(sessionId, 0)).status).toBe(202);
    await waitFor(() => sockets[0]!.readyState === 3);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "settled"));

    const first = await (await poll(sessionId, partials.nextEventId)).json();
    expect(first.events.some((event: { type: string }) => event.type === "Partial")).toBe(false);
    expect(first.events.filter((event: { type: string }) => event.type === "Final")).toEqual([
      expect.objectContaining({
        text: "We need to move the meeting.",
        rawText: "we need to move the meeting",
        cleaned: true,
      }),
    ]);
    expect(first.events.at(-1).type).toBe("Final");
    expect(cleanFinal).toHaveBeenCalledTimes(1);
    expect(cleanFinal).toHaveBeenCalledWith(
      learner.id,
      "we need to move the meeting",
      expect.objectContaining({ config: expect.any(Object), db: expect.any(Object), now: expect.any(Date) }),
    );
    const finalId = first.events.at(-1).id;
    expect((await (await poll(sessionId, finalId)).json()).events).toEqual([]);
    const logs = JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
    expect(logs).not.toContain("we need to move the meeting");
    expect(logs).not.toContain(process.env.META_API_KEY);
    warn.mockRestore();
    error.mockRestore();
  });

  const endedWithText = async (learnerId: string, sessionId: string) => {
    await waitFor(() => reservationRows(learnerId).some((row) => row.status === "unknown"));
    let events: Array<{ type: string }> = [];
    await waitFor(async () => {
      ({ events } = await (await poll(sessionId)).json() as { events: typeof events });
      return events.some(({ type }) => type === "Final");
    });
    expect(events.at(-1)).toMatchObject({
      type: "Final", text: "We need to move the meeting.", rawText: "we need to move the meeting", cleaned: true,
    });
    expect(events.some(({ type }) => type === "Error")).toBe(false);
    expect(cleanFinal).toHaveBeenCalledTimes(1);
    // How the provider bills a broken end is not known.
    expect(reservationRows(learnerId).every((row) => row.status === "unknown")).toBe(true);
    expect(readDailyModelUsage(learnerId, { db: db() })).toMatchObject([{ requests: 1 }]);
  };

  it.each([1005, 1006, 1011])("keeps the finished text when the provider closes with code %i", async (code) => {
    plan.closeCode = code;
    const { learner } = login();
    const { sessionId } = await (await start(startInput({ maxDurationSeconds: 1800 }))).json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await endedWithText(learner.id, sessionId);
  });

  it("keeps the finished text when an error comes before the connection drops", async () => {
    plan.closeOnEnd = false;
    const { learner } = login();
    const { sessionId } = await (await start(startInput({ maxDurationSeconds: 1800 }))).json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    sockets[0]!.dispatchEvent(new Event("error"));
    sockets[0]!.close(1006);
    await endedWithText(learner.id, sessionId);
  });

  it.each([
    ["no final text", { sendFinalOnEnd: false }],
    ["an empty final text", { finalText: " " }],
  ])("reports an abnormal close with %s as an error and keeps uncertain reservations charged", async (_what, without) => {
    Object.assign(plan, { closeCode: 1011 }, without);
    const { learner } = login();
    const { sessionId } = await (await start(startInput({ maxDurationSeconds: 1800 }))).json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "unknown"));
    expect(cleanFinal).not.toHaveBeenCalled();
    const events = await (await poll(sessionId)).json();
    expect(events.events.some((event: { type: string }) => event.type === "Final")).toBe(false);
    expect(events.events.at(-1)).toMatchObject({ type: "Error", code: "provider_unavailable" });
  });

  it("does not pass off a text that ended before the person stopped as the whole dictation", async () => {
    plan.onAudio = (socket) => {
      socket.emitProviderEvent({ type: "transcript", transcript: "we need", final: true });
      setTimeout(() => socket.close(1011), 0);
    };
    const { learner } = login();
    const { sessionId } = await (await start(startInput({ maxDurationSeconds: 1800 }))).json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "unknown"));
    const { events } = await (await poll(sessionId)).json();
    expect(events.some((event: { type: string }) => event.type === "Final")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "Error", code: "provider_unavailable" });
  });

  it("does not expose provider error details containing a key or transcript", async () => {
    const privateText = "private dictated phrase; do not expose";
    const fakeKey = process.env.META_API_KEY!;
    const spies = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];
    plan.onAudio = (socket) => socket.emitProviderEvent({
      type: "error",
      error: { message: `credential=${fakeKey}; transcript=${privateText}` },
    });
    const { learner } = login();
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "unknown"));

    const events = await (await poll(sessionId)).json();
    const publicPayload = JSON.stringify(events);
    const logs = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    expect(publicPayload).not.toContain(fakeKey);
    expect(publicPayload).not.toContain(privateText);
    expect(events.events.some((event: { type: string }) => event.type === "Final")).toBe(false);
    expect(events.events.at(-1)).toMatchObject({
      type: "Error",
      code: "provider_unavailable",
      message: "Live dictation is not available right now. Please try again.",
    });
    expect(logs).not.toContain(fakeKey);
    expect(logs).not.toContain(privateText);
    expect(cleanFinal).not.toHaveBeenCalled();
  });

  it("rechecks the session after a slow audio body is read and before forwarding or extending budget", async () => {
    const { learner } = login();
    const started = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await started.json();
    let bodyUnblocked!: () => void;
    let bodyPullStarted!: () => void;
    const unblocked = new Promise<void>((resolve) => { bodyUnblocked = resolve; });
    const pulling = new Promise<void>((resolve) => { bodyPullStarted = resolve; });
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent) return;
        sent = true;
        bodyPullStarted();
        await unblocked;
        controller.enqueue(new Uint8Array(16 * 1024));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const request = new Request(`http://localhost:3000/api/speech/stream/${sessionId}/audio`, {
      method: "POST",
      headers: {
        ...cookieHeader(),
        "content-type": "application/octet-stream",
        "content-length": String(16 * 1024),
        "x-audio-sequence": "0",
      },
      body,
      duplex: "half",
    } as RequestInit);
    const responsePromise = audioRoute(request, { params: Promise.resolve({ sessionId }) });
    await pulling;
    db().prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), hashToken(session.cookie!));
    bodyUnblocked();

    const response = await responsePromise;
    expect(response.status).toBe(401);
    expect(sockets[0]!.sent.filter((item) => typeof item !== "string")).toHaveLength(0);
    expect(reservationRows(learner.id)).toEqual([
      expect.objectContaining({ units: 10, status: "settled", max_cost_micros: 625 }),
    ]);
  });

  it("skips cleanup and suppresses a pending final if the session expires before normal provider close", async () => {
    plan.closeOnEnd = false;
    const { learner } = login();
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    const registry = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("gloss.speech.stream.registry.v1")] as {
      byId: Map<string, { finalReceived: boolean; status: string; events: unknown[] }>;
    };
    await waitFor(() => registry.byId.get(sessionId)?.finalReceived === true);

    db().prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), hashToken(session.cookie!));
    sockets[0]!.close(1000);
    await waitFor(() => registry.byId.get(sessionId)?.status === "cancelled");

    expect(cleanFinal).not.toHaveBeenCalled();
    expect(db().prepare(
      "SELECT COUNT(*) AS count FROM usage_reservations WHERE learner_id = ? AND role = 'dictation_cleanup'",
    ).get(learner.id)).toMatchObject({ count: 0 });
    expect(reservationRows(learner.id)).toEqual([
      expect.objectContaining({ units: 10, status: "settled", max_cost_micros: 625 }),
    ]);
    expect(registry.byId.get(sessionId)?.events).toEqual([]);
    const unauthorizedPoll = await poll(sessionId);
    expect(unauthorizedPoll.status).toBe(401);
    expect(JSON.stringify(await unauthorizedPoll.json())).not.toContain("we need to move the meeting");
  });

  it("refuses an oversized provider transcript without truncating speech", async () => {
    plan.finalText = "x".repeat(256 * 1024 + 1);
    const { learner } = login();
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "unknown"));
    expect(cleanFinal).not.toHaveBeenCalled();
    const events = await (await poll(sessionId)).json();
    expect(events.events.some((event: { type: string }) => event.type === "Final")).toBe(false);
    expect(events.events.at(-1)).toMatchObject({ type: "Error", code: "provider_unavailable" });
  });

  it("waits for the provider to close, then gives the finished text if it never does", async () => {
    vi.useFakeTimers();
    plan.closeOnEnd = false;
    const { learner } = login();
    const { sessionId } = await (await start(startInput({ maxDurationSeconds: 1800 }))).json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await waitFor(() => sockets[0]!.sent.some((item) => item === JSON.stringify({ type: "endStream" })));
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanFinal).not.toHaveBeenCalled();
    expect(reservationRows(learner.id).some((row) => row.status === "settled")).toBe(false);
    await vi.advanceTimersByTimeAsync(15_001);
    vi.useRealTimers();
    await endedWithText(learner.id, sessionId);
    expect(sockets[0]!.readyState).toBe(3);
  });

  it("suppresses delivery on cancel, and closes funding on AI disable, BYOK switch and session revocation", async () => {
    const firstLogin = login();
    let response = await start(startInput({ maxDurationSeconds: 1800 }));
    let { sessionId } = await response.json();
    expect((await cancel(sessionId)).status).toBe(202);
    expect(reservationRows(firstLogin.learner.id)).toEqual([
      expect.objectContaining({ status: "settled", units: 10, actual_cost_micros: 0 }),
    ]);

    const second = login();
    response = await start(startInput({ maxDurationSeconds: 1800 }));
    ({ sessionId } = await response.json());
    setAiEnabled(false, { db: db() });
    expect((await sendAudio(sessionId, 0, new Uint8Array(1024))).status).toBe(503);
    expect(reservationRows(second.learner.id)).toEqual([
      expect.objectContaining({ status: "settled", units: 10, actual_cost_micros: 0 }),
    ]);

    setAiEnabled(true, { db: db() });
    const third = login();
    response = await start(startInput({ maxDurationSeconds: 1800 }));
    ({ sessionId } = await response.json());
    switchSessionToByok(third.sessionToken, { db: db() });
    expect((await sendAudio(sessionId, 0, new Uint8Array(1024))).status).toBe(409);
    expect(reservationRows(third.learner.id)).toEqual([
      expect.objectContaining({ status: "settled", units: 10, actual_cost_micros: 0 }),
    ]);

    const fourth = login();
    response = await start(startInput({ maxDurationSeconds: 1800 }));
    ({ sessionId } = await response.json());
    endSession(fourth.sessionToken, { db: db() });
    sweepSpeechStreamSessions();
    expect((await poll(sessionId)).status).toBe(401);
    expect(reservationRows(fourth.learner.id)).toEqual([
      expect.objectContaining({ status: "settled", units: 10, actual_cost_micros: 0 }),
    ]);
    expect(cleanFinal).not.toHaveBeenCalled();
  });

  it("bounds concurrent and retained process-local sessions", async () => {
    const active: Array<{ sessionId: string; cookie: string }> = [];
    for (let index = 0; index < 8; index++) {
      login();
      const cookie = session.cookie!;
      const response = await start(startInput({ maxDurationSeconds: 1800 }));
      expect(response.status).toBe(201);
      active.push({ sessionId: (await response.json()).sessionId, cookie });
    }
    login();
    expect((await start(startInput({ maxDurationSeconds: 1800 }))).status).toBe(429);
    for (const item of active) {
      session.cookie = item.cookie;
      expect((await cancel(item.sessionId, cookieHeader(item.cookie))).status).toBe(202);
    }

    login();
    const first = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId: firstId } = await first.json();
    expect((await cancel(firstId)).status).toBe(202);
    for (let index = 0; index < 64; index++) {
      const current = await start(startInput({ maxDurationSeconds: 1800 }));
      expect(current.status).toBe(201);
      const { sessionId } = await current.json();
      expect((await cancel(sessionId)).status).toBe(202);
    }
    const registry = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("gloss.speech.stream.registry.v1")] as {
      byId: Map<string, unknown>;
    };
    expect(registry.byId.size).toBeLessThanOrEqual(72);
    session.cookie = active[0]!.cookie;
    expect((await poll(active[0]!.sessionId)).status).toBe(404);
  });

  it("preserves unacknowledged final text at capacity and rejects a new start before reserving", async () => {
    const { learner } = login();
    const finals: string[] = [];
    for (let index = 0; index < 72; index++) {
      const response = await start(startInput({ maxDurationSeconds: 1800 }));
      expect(response.status).toBe(201);
      const { sessionId } = await response.json();
      finals.push(sessionId);
      expect((await stop(sessionId, -1)).status).toBe(202);
      await waitFor(() => sockets[index]!.readyState === 3);
      await waitFor(() => reservationRows(learner.id).filter((row) => row.status === "settled").length === index + 1);
    }

    const socketCount = sockets.length;
    const reservationCount = reservationRows(learner.id).length;
    const blocked = await start(startInput({ maxDurationSeconds: 1800 }));
    expect(blocked.status).toBe(429);
    expect(sockets).toHaveLength(socketCount);
    expect(reservationRows(learner.id)).toHaveLength(reservationCount);
    const delivered = await (await poll(finals[0]!)).json();
    expect(delivered.events.some((event: { type: string }) => event.type === "Final")).toBe(true);
  });

  it("accepts a durable dispatch claim once and rejects copied or reused claims before connecting", async () => {
    const { learner } = login();
    const streamId = crypto.randomUUID();
    const config = getConfig();
    const now = new Date();
    const reservation = reserve({
      learnerId: learner.id,
      kind: "asrSeconds",
      role: SPEECH_STREAM_ROLE,
      requestId: `speech-stream:${streamId}:block:0`,
      units: 10,
      maxCostMicros: 625,
    }, { db: db(), config, now });
    const claim = claimSpeechStreamDispatch(reservation, streamId, { db: db(), config, now });
    const base = {
      sessionId: streamId,
      learnerId: learner.id,
      apiKey: "mock-key",
      audioEncoding: "PCM_16KHZ" as const,
      onEvent: vi.fn(),
    };
    const copied = { ...claim };
    await expect(openMetaRealtimeSession({ ...base, initialClaim: copied }, {
      createSocket: (url) => {
        const socket = new FakeMetaSocket(url, {});
        sockets.push(socket);
        return socket;
      },
    })).rejects.toThrow(/claim is invalid/);
    expect(sockets).toHaveLength(0);

    const connection = await openMetaRealtimeSession({ ...base, initialClaim: claim }, {
      createSocket: (url) => {
        const socket = new FakeMetaSocket(url, {});
        sockets.push(socket);
        return socket;
      },
    });
    await expect(openMetaRealtimeSession({ ...base, initialClaim: claim }, {
      createSocket: (url) => {
        const socket = new FakeMetaSocket(url, {});
        sockets.push(socket);
        return socket;
      },
    })).rejects.toThrow(/claim is invalid/);
    expect(sockets).toHaveLength(1);
    connection.close();
  });

  it("never falls through to the runtime WebSocket when model mock mode is enabled", async () => {
    const previous = process.env.GLOSSY_MODEL_MOCK;
    const previousKey = process.env.META_API_KEY;
    process.env.GLOSSY_MODEL_MOCK = "true";
    process.env.META_API_KEY = "";
    const webSocket = vi.fn(() => { throw new Error("network WebSocket must not be constructed"); });
    vi.stubGlobal("WebSocket", webSocket);
    try {
      const { learner } = login();
      const response = await start(startInput({ maxDurationSeconds: 1800 }));
      expect(response.status).toBe(201);
      const { sessionId } = await response.json();
      mono = 1_000;
      await sendAudio(sessionId, 0, new Uint8Array(1024));
      await stop(sessionId, 0);
      await waitFor(() => cleanFinal.mock.calls.length === 1);
      await waitFor(() => reservationRows(learner.id).some((row) => row.status === "settled"));
      expect(webSocket).not.toHaveBeenCalled();
      expect((await (await poll(sessionId)).json()).events.some((event: { rawText?: string }) => event.rawText === "Mocked dictation")).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.GLOSSY_MODEL_MOCK;
      else process.env.GLOSSY_MODEL_MOCK = previous;
      if (previousKey === undefined) delete process.env.META_API_KEY;
      else process.env.META_API_KEY = previousKey;
    }
  });

  it("journals the delivered final once and not after cancellation", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const { learner } = login();
    const { expressionId } = seedExpression(learner.id, { text: "move the meeting" });
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId, recordingId } = await response.json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await waitFor(() => sockets[0]!.readyState === 3);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "settled"));

    const first = await (await poll(sessionId)).json();
    const finalEvent = first.events.at(-1);
    expect(finalEvent).toMatchObject({
      type: "Final",
      rawText: "we need to move the meeting",
      countedWords: [{ word: "move the meeting", useCount: 1 }],
    });
    // The response is ready and the journal work is still only queued.
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
    expect(tasks).toHaveLength(1);

    await tasks.shift()!();
    expect(db().prepare("SELECT kind, document_id FROM evidence_events WHERE learner_id = ?").all(learner.id)).toEqual([
      { kind: "independent_speaking", document_id: `speech:${recordingId}` },
    ]);
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ? AND expression_id = ?").get(learner.id, expressionId)).toEqual({ n: 1 });

    // A replay of the same final response schedules nothing new.
    const replay = await (await poll(sessionId, finalEvent.id)).json();
    expect(replay.events).toEqual([]);
    expect(tasks).toHaveLength(0);
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 1 });
  });

  it("does not journal twice when the same original cursor delivers the Final again", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const { learner } = login();
    seedExpression(learner.id, { text: "move the meeting" });
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await waitFor(() => sockets[0]!.readyState === 3);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "settled"));

    const first = await (await poll(sessionId)).json();
    expect(first.events.at(-1).type).toBe("Final");
    expect(tasks).toHaveLength(1);
    await tasks.shift()!();
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 1 });

    // An unchanged cursor is not an acknowledgement: the response still
    // carries Final, but the evidence was taken only once.
    const replay = await (await poll(sessionId)).json();
    expect(replay.events.at(-1).type).toBe("Final");
    expect(tasks).toHaveLength(1);
    await tasks.shift()!();
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 1 });
  });

  it("swallows an evidence write failure after delivering the Final", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const { learner } = login();
    seedExpression(learner.id, { text: "move the meeting" });
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await waitFor(() => sockets[0]!.readyState === 3);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "settled"));

    const final = await (await poll(sessionId)).json();
    expect(final.events.at(-1)).toMatchObject({ type: "Final", rawText: "we need to move the meeting" });
    expect(tasks).toHaveLength(1);

    db().exec(
      "CREATE TEMP TRIGGER evidence_write_fails BEFORE INSERT ON evidence_events " +
      "WHEN NEW.kind = 'independent_speaking' BEGIN SELECT RAISE(ABORT, 'journal down'); END",
    );
    try {
      await expect(tasks.shift()!()).resolves.toBeUndefined();
    } finally {
      db().exec("DROP TRIGGER IF EXISTS evidence_write_fails");
    }
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
  });

  it("journals nothing for non-English or clean-up-only stream finals", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const { learner } = login();
    seedExpression(learner.id, { text: "reunion" });
    seedExpression(learner.id, { text: "next friday" });

    plan.finalText = "Hola, necesito mover la reunion para el viernes.";
    const first = await start(startInput({ maxDurationSeconds: 1800 }));
    const firstSession = await first.json();
    mono = 1_000;
    await sendAudio(firstSession.sessionId, 0, new Uint8Array(1024));
    await stop(firstSession.sessionId, 0);
    await waitFor(() => sockets[0]!.readyState === 3);
    const spanish = await (await poll(firstSession.sessionId)).json();
    expect(spanish.events.at(-1)).toMatchObject({ type: "Final", countedWords: [] });
    await tasks.shift()!();
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });

    plan.finalText = "we move the meeting to friday";
    cleanFinal.mockResolvedValue("So we need to move the meeting to next Friday.");
    const second = await start(startInput({ maxDurationSeconds: 1800 }));
    const secondSession = await second.json();
    mono = 1_000;
    await sendAudio(secondSession.sessionId, 0, new Uint8Array(1024));
    await stop(secondSession.sessionId, 0);
    await waitFor(() => sockets[1]!.readyState === 3);
    const cleanedOnly = await (await poll(secondSession.sessionId)).json();
    expect(cleanedOnly.events.at(-1)).toMatchObject({
      type: "Final",
      rawText: "we move the meeting to friday",
      countedWords: [],
    });
    await tasks.shift()!();
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
  });

  it("counts learned words from the raw transcript once per day and never from the edited text", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const { learner } = login();
    const meeting = seedExpression(learner.id, { text: "meeting" }).expressionId;
    const deadline = seedExpression(learner.id, { text: "deadline" }).expressionId;
    const addedOnly = seedExpression(learner.id, { text: "follow-up" }).expressionId;
    const transcript = "we need to move the meeting and the deadline";
    plan.finalText = transcript;
    cleanFinal.mockResolvedValue("We need to move the meeting with a follow-up.");

    const firstStart = await start(startInput({ maxDurationSeconds: 1800 }));
    const firstSession = await firstStart.json();
    mono = 1_000;
    await sendAudio(firstSession.sessionId, 0, new Uint8Array(1024));
    await stop(firstSession.sessionId, 0);
    await waitFor(() => sockets[0]!.readyState === 3);
    const first = await (await poll(firstSession.sessionId)).json();
    expect(first.events.at(-1)).toMatchObject({
      type: "Final",
      rawText: transcript,
      text: "We need to move the meeting with a follow-up.",
      countedWords: [{ word: "meeting", useCount: 1 }, { word: "deadline", useCount: 1 }],
    });
    expect(db().prepare("SELECT word_id, kind FROM word_use_events WHERE learner_id = ?").all(learner.id)).toEqual(expect.arrayContaining([
      { word_id: meeting, kind: "independent_speaking" },
      { word_id: deadline, kind: "independent_speaking" },
    ]));
    await tasks.shift()!();

    const secondStart = await start(startInput({ maxDurationSeconds: 1800 }));
    const secondSession = await secondStart.json();
    mono = 2_000;
    await sendAudio(secondSession.sessionId, 0, new Uint8Array(1024));
    await stop(secondSession.sessionId, 0);
    await waitFor(() => sockets[1]!.readyState === 3);
    const second = await (await poll(secondSession.sessionId)).json();
    expect(second.events.at(-1)).toMatchObject({ type: "Final", countedWords: [] });
    expect(db().prepare("SELECT COUNT(*) AS n FROM word_use_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 2 });
    await tasks.shift()!();

    plan.finalText = "hola necesito mover la reunion";
    cleanFinal.mockResolvedValue("Hola, necesito mover la reunion.");
    const thirdStart = await start(startInput({ maxDurationSeconds: 1800 }));
    const thirdSession = await thirdStart.json();
    mono = 3_000;
    await sendAudio(thirdSession.sessionId, 0, new Uint8Array(1024));
    await stop(thirdSession.sessionId, 0);
    await waitFor(() => sockets[2]!.readyState === 3);
    const third = await (await poll(thirdSession.sessionId)).json();
    expect(third.events.at(-1)).toMatchObject({ type: "Final", countedWords: [] });
    expect(db().prepare("SELECT COUNT(*) AS n FROM word_use_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 2 });
    expect(db().prepare("SELECT COUNT(*) AS n FROM word_use_events WHERE word_id = ?").get(addedOnly)).toEqual({ n: 0 });
    await tasks.shift()!();
  });

  it("skips journaling when the stream is cancelled before the deferred write", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const { learner } = login();
    seedExpression(learner.id, { text: "move the meeting" });
    const response = await start(startInput({ maxDurationSeconds: 1800 }));
    const { sessionId } = await response.json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await stop(sessionId, 0);
    await waitFor(() => sockets[0]!.readyState === 3);
    await waitFor(() => reservationRows(learner.id).some((row) => row.status === "settled"));

    const final = await (await poll(sessionId)).json();
    expect(final.events.at(-1).type).toBe("Final");
    expect(tasks).toHaveLength(1);
    expect((await cancel(sessionId)).status).toBe(202);
    await tasks.shift()!();
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
  });
});

describe("live dictation in Usage", () => {
  const LIVE = [
    // 2 seconds of speech over a 3 second connection, at the published hourly price.
    { provider: "vercel", model: "microsoft/mai-transcribe-2-streaming", costMicros: 300, priceStatus: "known" },
    { provider: "elevenlabs", model: "scribe_v3_live", costMicros: 123, priceStatus: "known" },
    { provider: "soniox", model: "stt-rt-v6", costMicros: 100, priceStatus: "estimated" },
  ] as const;
  let provider: SpeechStreamProviderOpenInput;

  async function liveByok(choice: { provider: string; model: string }, openFails = false) {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, choice.provider, `${choice.provider}-usage-test-credential`, {}, { db: db() });
    saveDictationChoice(byok.learner.id, choice.provider, choice.model);
    installSpeechStreamTestRuntime({
      openProvider: async (_selection, input) => {
        if (openFails) throw new Error("no connection");
        provider = input;
        return { extendCoverage() {}, async sendAudio() {}, async endStream() {}, close() {} };
      },
      monotonicNow: () => mono,
    });
    return byok.learner.id;
  }

  async function speak(seconds: number) {
    const { sessionId } = await (await start()).json();
    mono += (seconds + 1) * 1000;
    const frames = seconds * 4;
    for (let index = 0; index < frames; index += 1) {
      expect((await sendAudio(sessionId, index, new Uint8Array(8_000))).status).toBe(202);
    }
    return { sessionId, last: frames - 1 };
  }

  const month = () => new Date().toISOString().slice(0, 7);
  const daily = (learnerId: string) => readDailyModelUsage(learnerId, { db: db() });
  const roles = (learnerId: string) => readMonthlyRoleModelUsage(learnerId, month(), { db: db() });

  it.each(LIVE)("counts one $provider session with its seconds and price", async (choice) => {
    const learnerId = await liveByok(choice);
    const { sessionId, last } = await speak(2);
    const stopped = stop(sessionId, last);
    provider.onEvent({ type: "transcript", transcript: "we need to move", final: true });
    provider.onEvent({ type: "closed", code: 1000 });
    await stopped;
    await waitFor(() => daily(learnerId).length === 1);
    // Reading and closing again must not count it twice.
    await poll(sessionId);
    await cancel(sessionId);

    expect(daily(learnerId)).toMatchObject([{
      provider: choice.provider, task: "dictation", requests: 1, audioSeconds: 2,
      costMicros: choice.costMicros, unpricedRequests: 0, priceStatus: choice.priceStatus,
    }]);
    expect(roles(learnerId)).toMatchObject([{
      role: SPEECH_STREAM_ROLE, provider: choice.provider, requests: 1, answers: 1, fallbackSwitches: 0,
      audioSeconds: 2, audioUnknownRequests: 0,
    }]);
  });

  it("counts a session longer than one reservation once", async () => {
    const learnerId = await liveByok(LIVE[0]);
    const { sessionId } = await speak(12);
    expect(reservationRows(learnerId)).toHaveLength(2);
    await cancel(sessionId);
    expect(daily(learnerId)).toMatchObject([{ requests: 1, audioSeconds: 12 }]);
  });

  it("keeps the seconds of a cancelled or broken session and leaves its price unknown", async () => {
    const learnerId = await liveByok(LIVE[0]);
    const first = await speak(2);
    await cancel(first.sessionId);
    await cancel(first.sessionId);
    const input = startInput();
    const { sessionId } = await (await start({ ...input, recordingId: "33333333-3333-4333-8333-333333333333" })).json();
    provider.onEvent({ type: "failure" });
    await waitFor(() => daily(learnerId)[0]?.requests === 2);
    await cancel(sessionId);
    expect(daily(learnerId)).toMatchObject([{ requests: 2, audioSeconds: 2, costMicros: 0, unpricedRequests: 1 }]);
    expect(roles(learnerId)).toMatchObject([{ requests: 2, answers: 0, audioSeconds: 2 }]);
  });

  it.each([[false, 0, "settled"], [true, 1, "unknown"]] as const)(
    "with some speech already recognized: %s, a refused key leaves %i requests without a price", async (heard, unpriced, status) => {
      const learnerId = await liveByok(LIVE[0]);
      await speak(2);
      if (heard) provider.onEvent({ type: "transcript", transcript: "we need", final: false });
      provider.onEvent({ type: "failure", reason: "provider_key_rejected" });
      await waitFor(() => daily(learnerId).length === 1);
      expect(daily(learnerId)).toMatchObject([{ requests: 1, audioSeconds: 2, unpricedRequests: unpriced }]);
      expect(reservationRows(learnerId)).toMatchObject([{ status }]);
    });

  it("counts a session the provider never opened", async () => {
    const learnerId = await liveByok(LIVE[1], true);
    expect((await start()).status).toBe(503);
    expect(daily(learnerId)).toMatchObject([{ provider: "elevenlabs", requests: 1, audioSeconds: 0, costMicros: 0, unpricedRequests: 0 }]);
  });

  it("counts a hosted Meta session", async () => {
    const { learner } = login();
    const { sessionId, last } = await speak(2);
    await stop(sessionId, last);
    await waitFor(() => daily(learner.id).length > 0);
    expect(daily(learner.id)).toMatchObject([{ provider: "meta", task: "dictation", requests: 1, audioSeconds: 2, costMicros: 100 }]);
  });
});

describe("sessions that cost nothing", () => {

  it("cost nothing when no speech was sent", async () => {
    const { learner } = login();
    const { sessionId } = await (await start()).json();
    await cancel(sessionId);
    expect(reservationRows(learner.id)).toMatchObject([{ status: "settled", actual_cost_micros: 0 }]);
    expect(readDailyModelUsage(learner.id, { db: db() })).toMatchObject([{ requests: 1, audioSeconds: 0, unpricedRequests: 0 }]);
  });

  it("have an unknown cost when speech was sent before the cancel", async () => {
    const { learner } = login();
    const { sessionId } = await (await start()).json();
    mono = 1_000;
    await sendAudio(sessionId, 0, new Uint8Array(1024));
    await cancel(sessionId);
    expect(reservationRows(learner.id)).toMatchObject([{ status: "unknown", actual_cost_micros: null }]);
  });
});
