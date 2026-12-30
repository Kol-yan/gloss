import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSessionCookieName } from "@/server/auth/sessions";
import { createByokSession } from "@/server/auth/byok";
import {
  installSpeechStreamTestRuntime,
  resetSpeechStreamRegistry,
} from "@/server/dictation/stream";
import type {
  SpeechStreamProviderConnection,
  SpeechStreamProviderOpenInput,
  SpeechStreamProviderSelection,
} from "@/server/models/speech-stream-provider";
import { saveDictationEditing } from "@/server/dictation/settings";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { LOCAL_NO_KEY } from "@/shared/ai-settings";
import { SpeechStreamStartRequest } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
vi.mock("@/server/models/local-model", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/models/local-model")>();
  const { fetchMock: providerFetch } = await import("./helpers/app");
  return {
    ...actual,
    createLocalFetcher: () => providerFetch as unknown as ReturnType<typeof actual.createLocalFetcher>,
  };
});

import { POST as startRoute } from "@/app/api/speech/stream/route";
import { POST as audioRoute } from "@/app/api/speech/stream/[sessionId]/audio/route";
import { GET as eventsRoute } from "@/app/api/speech/stream/[sessionId]/events/route";
import { POST as stopRoute } from "@/app/api/speech/stream/[sessionId]/stop/route";
import { POST as dictateRoute } from "@/app/api/speech/dictate/route";
import { chatReply, db, fetchMock, installApp, makeWav, session } from "./helpers/app";

installApp();

const rawText = "we should leave before sunset";
const cleanedText = "We should leave before sunset.";
const OPENROUTER_KEY = `sk-or-v1-${"a".repeat(64)}`;
const LOCAL_ADDRESS = "http://127.0.0.1:11434/v1";
let selectedSpeechProvider: SpeechStreamProviderSelection | undefined;

const LIVE_WRITING_CHOICES = [
  {
    label: "Groq",
    provider: "groq",
    model: "openai/gpt-oss-20b",
    key: "groq-writing-test-key",
    endpoint: "https://api.groq.com/openai/v1/chat/completions",
  },
  {
    label: "OpenRouter",
    provider: "openrouter",
    model: "openai/gpt-oss-120b",
    key: OPENROUTER_KEY,
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
  },
  {
    label: "local",
    provider: "local",
    model: "local-writing-test-model",
    key: LOCAL_NO_KEY,
    endpoint: `${LOCAL_ADDRESS}/chat/completions`,
  },
] as const;

beforeEach(() => {
  selectedSpeechProvider = undefined;
  installSpeechStreamTestRuntime({
    openProvider: async (
      selection: SpeechStreamProviderSelection,
      input: SpeechStreamProviderOpenInput,
    ): Promise<SpeechStreamProviderConnection> => {
      selectedSpeechProvider = selection;
      return {
        extendCoverage: () => undefined,
        sendAudio: async () => undefined,
        endStream: async () => {
          input.onEvent({ type: "transcript", transcript: rawText, final: true });
          input.onEvent({ type: "closed", code: 1000 });
        },
        close: () => undefined,
      };
    },
  });
});

afterEach(() => {
  resetSpeechStreamRegistry();
  vi.unstubAllEnvs();
});

const cookieHeader = (): Record<string, string> => {
  const name = getSessionCookieName(undefined, "localhost:3000");
  return { cookie: `${name}=${encodeURIComponent(session.cookie ?? "")}` };
};

const startInput = (): SpeechStreamStartRequest => ({
  recordingId: crypto.randomUUID(),
  audioEncoding: "PCM_16KHZ",
  maxDurationSeconds: 300,
});

async function start() {
  const body = JSON.stringify(startInput());
  return startRoute(new Request("http://localhost:3000/api/speech/stream", {
    method: "POST",
    headers: { ...cookieHeader(), "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
    body,
  }));
}

async function sendAudio(sessionId: string) {
  const bytes = new Uint8Array(3_200);
  return audioRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/audio`, {
    method: "POST",
    headers: {
      ...cookieHeader(),
      "content-type": "application/octet-stream",
      "content-length": String(bytes.byteLength),
      "x-audio-sequence": "0",
    },
    body: bytes,
  }), { params: Promise.resolve({ sessionId }) });
}

async function stop(sessionId: string) {
  const body = JSON.stringify({ lastAudioSequence: 0 });
  return stopRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/stop`, {
    method: "POST",
    headers: { ...cookieHeader(), "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
    body,
  }), { params: Promise.resolve({ sessionId }) });
}

async function poll(sessionId: string) {
  return eventsRoute(new Request(
    `http://localhost:3000/api/speech/stream/${sessionId}/events?after=1&waitMs=1000`,
    { headers: { ...cookieHeader(), origin: "http://localhost:3000", "sec-fetch-site": "same-origin" } },
  ), { params: Promise.resolve({ sessionId }) });
}

async function uploadAfterStop(audio: Uint8Array) {
  const form = new FormData();
  form.append("audio", new Blob([audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "answer.wav");
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  return dictateRoute(new Request("http://localhost:3000/api/speech/dictate", {
    method: "POST",
    body,
    headers: {
      ...cookieHeader(),
      "content-type": encoded.headers.get("content-type") ?? "",
      "content-length": String(body.byteLength),
    },
  }));
}

describe("dictation uses the selected Writing model", () => {
  it.each(LIVE_WRITING_CHOICES)(
    "cleans a live own-key transcript with $label Writing while speech uses its separate provider",
    async (writing) => {
      const byok = createByokSession({ db: db() });
      session.cookie = byok.sessionToken;
      const { saveProviderKey } = await import("@/server/models/key-store");
      saveProviderKey(byok.learner.id, "soniox", "soniox-live-test-key", {}, { db: db() });
      if (writing.provider === "local") {
        vi.stubEnv("GLOSS_LOCAL_MODEL_ADDRESSES", LOCAL_ADDRESS);
        saveProviderKey(byok.learner.id, "local", LOCAL_NO_KEY, {
          address: LOCAL_ADDRESS,
          models: [writing.model],
        }, { db: db() });
      } else {
        saveProviderKey(byok.learner.id, writing.provider, writing.key, {}, { db: db() });
      }
      const preferences = defaultModelPreferences();
      preferences.tasks.dictation.primary = { provider: "soniox", model: "stt-rt-v6" };
      preferences.tasks.writing.primary = { provider: writing.provider, model: writing.model };
      saveModelPreferences(byok.learner.id, preferences, { db: db() });
      fetchMock.mockResolvedValueOnce(chatReply({ text: cleanedText }));

      const started = await start();
      expect(started.status).toBe(201);
      expect(selectedSpeechProvider).toMatchObject({ provider: "soniox", model: "stt-rt-v6" });
      const { sessionId } = await started.json();
      expect((await sendAudio(sessionId)).status).toBe(202);
      expect((await stop(sessionId)).status).toBe(202);
      const events = await (await poll(sessionId)).json();

      expect(events.events.at(-1)).toMatchObject({
        type: "Final",
        text: cleanedText,
        rawText,
        cleaned: true,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]?.[0]).toBe(writing.endpoint);
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).model).toBe(writing.model);
    },
  );

  it("marks the live transcript as unedited when the edit is refused", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-live-test-key", {}, { db: db() });
    saveProviderKey(byok.learner.id, "openrouter", OPENROUTER_KEY, {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation.primary = { provider: "soniox", model: "stt-rt-v6" };
    saveModelPreferences(byok.learner.id, preferences, { db: db() });
    fetchMock.mockResolvedValueOnce(chatReply({ text: "Something else entirely was said here." }));

    const { sessionId } = await (await start()).json();
    await sendAudio(sessionId);
    await stop(sessionId);
    const events = await (await poll(sessionId)).json();

    expect(events.events.at(-1)).toMatchObject({
      type: "Final", text: rawText, rawText, cleaned: false, unedited: true,
    });
  });

  it("gives the words as said, at once and without a complaint, while there is no text model", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-live-test-key", {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation.primary = { provider: "soniox", model: "stt-rt-v6" };
    saveModelPreferences(byok.learner.id, preferences, { db: db() });
    const dictate = async () => {
      const { sessionId } = await (await start()).json();
      await sendAudio(sessionId);
      await stop(sessionId);
      return (await (await poll(sessionId)).json()).events.at(-1);
    };

    const plain = await dictate();
    expect(plain).toMatchObject({ type: "Final", text: rawText, rawText, cleaned: false });
    expect(plain).not.toHaveProperty("unedited");
    expect(fetchMock, "no request is tried").not.toHaveBeenCalled();

    // Turned on by the person it stays quiet too: Settings show what is missing.
    saveDictationEditing(byok.learner.id, { enabled: true }, db());
    expect(await dictate()).not.toHaveProperty("unedited");
    db().prepare("UPDATE learners SET dictation_editing_json = NULL WHERE id = ?").run(byok.learner.id);

    // A text key is all it takes: editing starts by itself.
    saveProviderKey(byok.learner.id, "openrouter", OPENROUTER_KEY, {}, { db: db() });
    fetchMock.mockResolvedValueOnce(chatReply({ text: cleanedText }));
    expect(await dictate()).toMatchObject({ type: "Final", text: cleanedText, cleaned: true });
  });

  it("uses the saved Writing fallback after the primary provider fails", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-live-test-key", {}, { db: db() });
    saveProviderKey(byok.learner.id, "groq", "groq-writing-test-key", {}, { db: db() });
    saveProviderKey(byok.learner.id, "openrouter", OPENROUTER_KEY, {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation.primary = { provider: "soniox", model: "stt-rt-v6" };
    preferences.tasks.writing = {
      primary: { provider: "groq", model: "openai/gpt-oss-20b" },
      fallback: { provider: "openrouter", model: "openai/gpt-oss-120b" },
    };
    saveModelPreferences(byok.learner.id, preferences, { db: db() });
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: "unavailable" } }, { status: 503 }));
    fetchMock.mockResolvedValueOnce(chatReply({ text: cleanedText }));

    const started = await start();
    expect(started.status).toBe(201);
    const { sessionId } = await started.json();
    expect((await sendAudio(sessionId)).status).toBe(202);
    expect((await stop(sessionId)).status).toBe(202);
    const events = await (await poll(sessionId)).json();

    expect(events.events.at(-1)).toMatchObject({ type: "Final", text: cleanedText, rawText, cleaned: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.groq.com/openai/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).model).toBe("openai/gpt-oss-20b");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).model).toBe("openai/gpt-oss-120b");
  });
});

describe("dictation after you stop for the web editor", () => {
  it("cleans the batch transcript with Writing while speech uses its own provider", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "groq", "groq-speech-test-key", {}, { db: db() });
    saveProviderKey(byok.learner.id, "openrouter", OPENROUTER_KEY, {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation.primary = { provider: "groq", model: "whisper-large-v3-turbo" };
    preferences.tasks.writing.primary = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    saveModelPreferences(byok.learner.id, preferences, { db: db() });
    fetchMock.mockResolvedValueOnce(Response.json({ text: rawText, duration: 2 }));
    fetchMock.mockResolvedValueOnce(chatReply({ text: cleanedText }));

    const response = await uploadAfterStop(makeWav({ seconds: 2 }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: cleanedText, rawText, cleaned: true, durationSeconds: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.groq.com/openai/v1/audio/transcriptions",
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
    expect((fetchMock.mock.calls[0]?.[1]?.body as FormData).get("model")).toBe("whisper-large-v3-turbo");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).model).toBe("openai/gpt-oss-120b");
  });

  it("does not call a dictation without a text model unedited", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    const { saveProviderKey } = await import("@/server/models/key-store");
    saveProviderKey(byok.learner.id, "soniox", "soniox-speech-test-key", {}, { db: db() });
    saveProviderKey(byok.learner.id, "groq", "groq-speech-test-key", {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation.primary = { provider: "groq", model: "whisper-large-v3-turbo" };
    // The chosen text model belongs to a provider without a key.
    preferences.tasks.writing.primary = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    saveModelPreferences(byok.learner.id, preferences, { db: db() });
    saveDictationEditing(byok.learner.id, { enabled: true }, db());
    fetchMock.mockResolvedValueOnce(Response.json({ text: rawText, duration: 2 }));

    const body = await (await uploadAfterStop(makeWav({ seconds: 2 }))).json();
    expect(body).toMatchObject({ text: rawText, cleaned: false });
    expect(body).not.toHaveProperty("unedited");
    expect(fetchMock, "only the speech request").toHaveBeenCalledOnce();
  });
});
