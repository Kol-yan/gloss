import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as dictateRoute } from "@/app/api/speech/dictate/route";
import { createByokSession } from "@/server/auth/byok";
import { MOCK_TRANSCRIPT, mockProviderFetch } from "@/server/models/mock-provider";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { readDailyModelUsage, readMonthlyRoleModelUsage } from "@/server/usage/counter";
import { db, fetchMock, installApp, makeWav, session } from "./helpers/app";

installApp();

// Regression coverage for Task V: dictation after you stop must work with
// every provider listed on the Models screen. Each case saves a provider key,
// selects the listed model for Dictation, and drives the real
// POST /api/speech/dictate route with the repository mock provider standing
// in for the network.
const GROQ_KEY = "groq-test-credential-123456789";
const GROQ_AVAILABILITY_KEY = "groq-availability-test-credential-123456789";
const SONIOX_KEY = "soniox-test-credential-123456789";
const ELEVENLABS_KEY = "elevenlabs-test-credential-123456789";
const VERCEL_KEY = "vercel-test-credential-123456789";
const OPENAI_KEY = "openai-test-credential-123456789";
const MISTRAL_KEY = "mistral-test-credential-123456789";
const GEMINI_KEY = "gemini-test-credential-123456789";
const OPENROUTER_KEY = `sk-or-v1-${"a".repeat(64)}`;

const AFTER_STOP_CASES = [
  { provider: "groq", model: "whisper-large-v3-turbo", key: GROQ_KEY },
  { provider: "groq", model: "whisper-large-v3", key: GROQ_KEY },
  { provider: "soniox", model: "stt-async-v6", key: SONIOX_KEY },
  { provider: "elevenlabs", model: "scribe_v3", key: ELEVENLABS_KEY },
  { provider: "vercel", model: "microsoft/mai-transcribe-2.5", key: VERCEL_KEY },
  { provider: "openai", model: "gpt-transcribe", key: OPENAI_KEY },
  { provider: "mistral", model: "voxtral-mini-transcribe-3-1", key: MISTRAL_KEY },
  { provider: "gemini-compatible", model: "gemini-transcribe-1", key: GEMINI_KEY },
] as const;

const TRANSCRIPTION_URLS: Record<string, string> = {
  groq: "https://api.groq.com/openai/v1/audio/transcriptions",
  soniox: "https://api.soniox.com/v1/files",
  elevenlabs: "https://api.elevenlabs.io/v1/speech-to-text",
  vercel: "https://ai-gateway.vercel.sh/v4/ai/transcription-model",
  openai: "https://api.openai.com/v1/audio/transcriptions",
  mistral: "https://api.mistral.ai/v1/audio/transcriptions",
  "gemini-compatible": "https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent",
};

async function upload(audio: Uint8Array) {
  const form = new FormData();
  form.append("audio", new Blob([audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "a.wav");
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  return dictateRoute(
    new Request("http://localhost/api/speech/dictate", {
      method: "POST",
      body,
      headers: {
        "content-type": encoded.headers.get("content-type") ?? "",
        "content-length": String(body.byteLength),
      },
    }),
  );
}

function byokLearner() {
  const { learner, sessionToken } = createByokSession({ db: db() });
  session.cookie = sessionToken;
  return learner;
}

function saveDictationChoice(learnerId: string,
  primary: { provider: string; model: string },
  fallback?: { provider: string; model: string },
) {
  const preferences = defaultModelPreferences();
  preferences.tasks.dictation = fallback ? { primary, fallback } : { primary };
  saveModelPreferences(learnerId, preferences, { db: db() });
}

beforeEach(() => {
  delete process.env.GLOSSY_MODEL_MOCK;
  fetchMock.mockImplementation((url: unknown, init?: RequestInit) =>
    mockProviderFetch(String(url), init),
  );
});

afterEach(() => {
  delete process.env.GLOSSY_MODEL_MOCK;
});

describe("dictation after you stop with every listed provider", () => {
  it.each(AFTER_STOP_CASES)(
    "transcribes with $provider $model when its key is saved and selected",
    async ({ provider, model, key }) => {
      const { saveProviderKey } = await import("@/server/models/key-store");
      const learner = byokLearner();
      saveProviderKey(learner.id, provider, key);
      saveDictationChoice(learner.id, { provider, model });

      const response = await upload(makeWav({ seconds: 2 }));

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.rawText).toBe(MOCK_TRANSCRIPT);
      const providerCall = fetchMock.mock.calls.find(([url]) => String(url) === TRANSCRIPTION_URLS[provider]);
      expect(providerCall).toBeDefined();
      const [, init] = providerCall!;
      if (provider === "elevenlabs") {
        expect(new Headers(init.headers).get("xi-api-key")).toBe(key);
      } else if (provider === "gemini-compatible") {
        expect(new Headers(init.headers).get("x-goog-api-key")).toBe(key);
      } else {
        expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${key}`);
      }
      if (provider === "groq") {
        expect((init.body as FormData).get("model")).toBe(model);
      } else if (provider === "openai" || provider === "mistral") {
        // The documented form: these two fields and nothing about the person.
        expect([...(init.body as FormData).keys()].sort()).toEqual(["file", "model"]);
        expect((init.body as FormData).get("model")).toBe(model);
      } else if (provider === "gemini-compatible") {
        const { contents, ...rest } = JSON.parse(String(init.body));
        expect(rest).toEqual({});
        expect(contents).toEqual([{ parts: [{ inlineData: { mimeType: "audio/wav", data: expect.any(String) } }] }]);
      } else if (provider === "elevenlabs") {
        expect((init.body as FormData).get("model_id")).toBe(model);
      } else if (provider === "soniox") {
        const createCall = fetchMock.mock.calls.find(([url]) => String(url) === "https://api.soniox.com/v1/transcriptions");
        expect(createCall).toBeDefined();
        expect(JSON.parse(String(createCall![1].body))).toMatchObject({ model, file_id: "mock-file" });
      } else {
        expect(new Headers(init.headers).get("ai-model-id")).toBe(model);
      }
    },
  );

  it("uses the backup model after a quota error on the first one", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "groq", GROQ_KEY);
    saveProviderKey(learner.id, "openrouter", OPENROUTER_KEY);
    saveDictationChoice(
      learner.id,
      { provider: "groq", model: "whisper-large-v3-turbo" },
      { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" },
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 429, message: "quota used" } }), {
        status: 429,
        headers: { "Retry-After": "1" },
      }),
    );

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(200);
    expect((await response.json()).rawText).toBe(MOCK_TRANSCRIPT);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1][0])).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get("authorization")).toBe(`Bearer ${OPENROUTER_KEY}`);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body)).model).toBe("meta/muse-voice-transcribe-1.0");
  });

  it("uses the backup model after an availability error on the first one", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "groq", GROQ_AVAILABILITY_KEY);
    saveProviderKey(learner.id, "openrouter", OPENROUTER_KEY);
    saveDictationChoice(
      learner.id,
      { provider: "groq", model: "whisper-large-v3-turbo" },
      { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" },
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: "service_unavailable" } }), { status: 503 }),
    );

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(200);
    expect((await response.json()).rawText).toBe(MOCK_TRANSCRIPT);
    expect(String(fetchMock.mock.calls[1][0])).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
  });

  it("falls back to the saved Groq backup when Soniox returns HTTP 500", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "soniox", SONIOX_KEY);
    saveProviderKey(learner.id, "groq", GROQ_AVAILABILITY_KEY);
    saveDictationChoice(
      learner.id,
      { provider: "soniox", model: "stt-async-v6" },
      { provider: "groq", model: "whisper-large-v3-turbo" },
    );
    let sonioxCalls = 0;
    fetchMock.mockImplementation((url: unknown, init?: RequestInit) => {
      if (String(url).startsWith("https://api.soniox.com/v1/")) {
        sonioxCalls += 1;
        return Promise.resolve(Response.json({ error_type: "internal_error" }, { status: 500 }));
      }
      return mockProviderFetch(String(url), init);
    });

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(200);
    expect((await response.json()).rawText).toBe(MOCK_TRANSCRIPT);
    expect(sonioxCalls).toBeGreaterThan(0);
    const groqCall = fetchMock.mock.calls.find(([url]) => String(url) === TRANSCRIPTION_URLS.groq);
    expect(groqCall).toBeDefined();
    expect(new Headers(groqCall![1].headers).get("authorization")).toBe(`Bearer ${GROQ_AVAILABILITY_KEY}`);
    expect((groqCall![1].body as FormData).get("model")).toBe("whisper-large-v3-turbo");
    const firstSonioxIndex = fetchMock.mock.calls.findIndex(([url]) =>
      String(url).startsWith("https://api.soniox.com/v1/"));
    expect(firstSonioxIndex).toBeGreaterThanOrEqual(0);
    expect(firstSonioxIndex).toBeLessThan(fetchMock.mock.calls.findIndex(([url]) =>
      String(url) === TRANSCRIPTION_URLS.groq));
  });

  it("falls back to the saved Groq backup when the Soniox job fails with internal_error", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "soniox", SONIOX_KEY);
    saveProviderKey(learner.id, "groq", GROQ_AVAILABILITY_KEY);
    saveDictationChoice(
      learner.id,
      { provider: "soniox", model: "stt-async-v6" },
      { provider: "groq", model: "whisper-large-v3-turbo" },
    );
    let pollCalls = 0;
    fetchMock.mockImplementation((url: unknown, init?: RequestInit) => {
      if (String(url) === "https://api.soniox.com/v1/transcriptions/mock-transcription" &&
        init?.method === "GET") {
        pollCalls += 1;
        return Promise.resolve(Response.json({
          id: "mock-transcription",
          status: "failed",
          error_type: "internal_error",
        }));
      }
      return mockProviderFetch(String(url), init);
    });

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(200);
    expect((await response.json()).rawText).toBe(MOCK_TRANSCRIPT);
    expect(pollCalls).toBeGreaterThan(0);
    const groqCall = fetchMock.mock.calls.find(([url]) => String(url) === TRANSCRIPTION_URLS.groq);
    expect(groqCall).toBeDefined();
    expect(new Headers(groqCall![1].headers).get("authorization")).toBe(`Bearer ${GROQ_AVAILABILITY_KEY}`);
    expect((groqCall![1].body as FormData).get("model")).toBe("whisper-large-v3-turbo");
    const pollIndex = fetchMock.mock.calls.findIndex(([url]) =>
      String(url) === "https://api.soniox.com/v1/transcriptions/mock-transcription");
    expect(pollIndex).toBeGreaterThanOrEqual(0);
    expect(pollIndex).toBeLessThan(fetchMock.mock.calls.findIndex(([url]) =>
      String(url) === TRANSCRIPTION_URLS.groq));
  });

  // Two seconds of speech at the published hourly price; Groq bills ten seconds at least.
  it.each([
    ["groq", "whisper-large-v3-turbo", `${GROQ_KEY}-usage`, 112, "known"],
    ["groq", "whisper-large-v3", `${GROQ_KEY}-usage`, 309, "known"],
    ["soniox", "stt-async-v6", SONIOX_KEY, 56, "estimated"],
    ["elevenlabs", "scribe_v3", ELEVENLABS_KEY, 112, "known"],
    ["vercel", "microsoft/mai-transcribe-2.5", VERCEL_KEY, 56, "known"],
    ["openai", "gpt-transcribe", OPENAI_KEY, 150, "known"],
    ["mistral", "voxtral-mini-transcribe-3-1", MISTRAL_KEY, 117, "known"],
    ["gemini-compatible", "gemini-transcribe-1", GEMINI_KEY, 107, "estimated"],
  ] as const)("counts the seconds and price of %s %s in Usage", async (provider, model, key, costMicros, priceStatus) => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, provider, key);
    saveDictationChoice(learner.id, { provider, model });
    expect((await upload(makeWav({ seconds: 2 }))).status).toBe(200);
    expect(readDailyModelUsage(learner.id, { db: db() }).filter((row) => row.task === "dictation")).toMatchObject([{
      provider, requests: 1, audioSeconds: 2, costMicros, unpricedRequests: 0, priceStatus,
    }]);
  });

  it("moves a saved choice of MAI-Transcribe 2 to its successor, as main model and as fallback", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const { readModelPreferences } = await import("@/server/models/settings");
    const old = { provider: "vercel", model: "microsoft/mai-transcribe-2" };
    const current = { provider: "vercel", model: "microsoft/mai-transcribe-2.5" };
    const learner = byokLearner();
    saveProviderKey(learner.id, "vercel", VERCEL_KEY);
    saveDictationChoice(learner.id, current, current);
    // The row as an earlier version of gloss wrote it.
    db().prepare(`UPDATE learner_model_preferences SET preferences_json = replace(preferences_json,
      'mai-transcribe-2.5', 'mai-transcribe-2') WHERE learner_id = ?`).run(learner.id);
    expect(db().prepare("SELECT preferences_json AS json FROM learner_model_preferences WHERE learner_id = ?")
      .get(learner.id)?.json).toContain(JSON.stringify(old));
    expect(readModelPreferences(learner.id, db()).tasks.dictation).toEqual({ primary: current, fallback: current });
    expect((await upload(makeWav({ seconds: 2 }))).status).toBe(200);
    const [, init] = fetchMock.mock.calls.find(([url]) => String(url) === TRANSCRIPTION_URLS.vercel)!;
    expect(new Headers((init as RequestInit).headers).get("ai-model-id")).toBe(current.model);
    // The live model has no successor.
    saveDictationChoice(learner.id, { provider: "vercel", model: "microsoft/mai-transcribe-2-streaming" });
    expect(readModelPreferences(learner.id, db()).tasks.dictation.primary.model).toBe("microsoft/mai-transcribe-2-streaming");
  });

  it("counts a failed Soniox job and the fallback that answered, each on its own provider", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "soniox", SONIOX_KEY);
    saveProviderKey(learner.id, "groq", GROQ_AVAILABILITY_KEY);
    saveDictationChoice(learner.id, { provider: "soniox", model: "stt-async-v6" },
      { provider: "groq", model: "whisper-large-v3-turbo" });
    fetchMock.mockImplementation((url: unknown, init?: RequestInit) =>
      String(url).startsWith("https://api.soniox.com/v1/")
        ? Promise.resolve(Response.json({ error_type: "internal_error" }, { status: 500 }))
        : mockProviderFetch(String(url), init));
    expect((await upload(makeWav({ seconds: 2 }))).status).toBe(200);
    const rows = readMonthlyRoleModelUsage(learner.id, new Date().toISOString().slice(0, 7), { db: db() })
      .filter((row) => row.role === "dictation_asr").sort((a, b) => a.provider.localeCompare(b.provider));
    expect(rows).toMatchObject([
      { provider: "groq", requests: 1, answers: 1, fallbackSwitches: 1, audioSeconds: 2, audioUnknownRequests: 0 },
      { provider: "soniox", requests: 1, answers: 0, fallbackSwitches: 0, audioSeconds: 0, audioUnknownRequests: 1 },
    ]);
  });

  it("reports a safe provider pause when transcription fails without a fallback", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "soniox", SONIOX_KEY);
    saveDictationChoice(learner.id, { provider: "soniox", model: "stt-async-v6" });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 500, message: "upstream broken" } }), {
        status: 500,
      }),
    );

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(429);
    expect((await response.json()).error).toMatchObject({
      code: "rate_limited",
      retryAt: expect.any(Number),
    });
  });

  it("returns empty text without cleanup when nothing was heard", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "vercel", VERCEL_KEY);
    saveDictationChoice(learner.id, { provider: "vercel", model: "microsoft/mai-transcribe-2.5" });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ text: "   " }), { status: 200 }),
    );

    const response = await upload(makeWav({ seconds: 1 }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      text: "",
      rawText: "",
      cleaned: false,
      durationSeconds: 1,
      countedWords: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("joins the parts of a Google answer, takes silence as no text, and never takes a refusal for silence", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "gemini-compatible", GEMINI_KEY);
    saveDictationChoice(learner.id, { provider: "gemini-compatible", model: "gemini-transcribe-1" });
    const answer = (candidate: unknown) => fetchMock.mockResolvedValueOnce(Response.json({ candidates: [candidate] }));
    answer({ content: { parts: [{ text: "Hello there." }, { text: "How are you?" }] }, finishReason: "STOP" });
    expect((await (await upload(makeWav({ seconds: 1 }))).json()).rawText).toBe("Hello there. How are you?");
    answer({ content: {}, finishReason: "STOP" });
    expect((await (await upload(makeWav({ seconds: 1 }))).json()).text).toBe("");
    answer({ finishReason: "SAFETY" });
    expect((await upload(makeWav({ seconds: 1 }))).status).toBeGreaterThanOrEqual(400);
  });

  it.each([
    ["openai", "gpt-transcribe", OPENAI_KEY, "https://api.openai.com/"],
    ["mistral", "voxtral-mini-transcribe-3-1", MISTRAL_KEY, "https://api.mistral.ai/"],
    ["gemini-compatible", "gemini-transcribe-1", GEMINI_KEY, "https://generativelanguage.googleapis.com/"],
  ])("lets the fallback answer when %s has reached its limit", async (provider, model, key, host) => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, provider, `${key}-limit`);
    saveProviderKey(learner.id, "groq", `${GROQ_KEY}-${provider}`);
    saveDictationChoice(learner.id, { provider, model }, { provider: "groq", model: "whisper-large-v3-turbo" });
    fetchMock.mockImplementation((url: unknown, init?: RequestInit) => String(url).startsWith(host)
      ? Promise.resolve(Response.json({ error: { code: 429, message: "limit" } }, { status: 429 }))
      : mockProviderFetch(String(url), init));
    const response = await upload(makeWav({ seconds: 2 }));
    expect(response.status).toBe(200);
    expect((await response.json()).rawText).toBe(MOCK_TRANSCRIPT);
  });

  it("asks for a key when the selected provider has none saved", async () => {
    const learner = byokLearner();
    saveDictationChoice(learner.id, { provider: "groq", model: "whisper-large-v3-turbo" });

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect((await response.json()).error).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The recorded route skips a live-only primary
  // in favour of the saved after-stop fallback; with no fallback the route
  // refuses without any model call. A live-only model id never reaches a batch
  // endpoint, and no same-provider counterpart is substituted.

  function sentText(url: unknown, init?: RequestInit): string {
    const parts = [String(url), JSON.stringify(init?.headers ?? {})];
    const body = init?.body;
    if (typeof body === "string") parts.push(body);
    else if (body instanceof FormData) {
      for (const value of body.values()) parts.push(typeof value === "string" ? value : value.name);
    }
    return parts.join("\n");
  }

  function expectModelNeverSent(model: string) {
    for (const [url, init] of fetchMock.mock.calls) {
      expect(sentText(url, init as RequestInit)).not.toContain(model);
    }
  }

  it("never sends a live primary model to a batch endpoint and uses the batch fallback", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "soniox", SONIOX_KEY);
    saveProviderKey(learner.id, "groq", "groq-for-recorded-fallback-fixture");
    saveDictationChoice(
      learner.id,
      { provider: "soniox", model: "stt-rt-v6" },
      { provider: "groq", model: "whisper-large-v3-turbo" },
    );

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(200);
    expect((await response.json()).rawText).toBe(MOCK_TRANSCRIPT);
    expectModelNeverSent("stt-rt-v6");
    const groqCall = fetchMock.mock.calls.find(([url]) => String(url) === TRANSCRIPTION_URLS.groq);
    expect(groqCall).toBeDefined();
    expect((groqCall![1].body as FormData).get("model")).toBe("whisper-large-v3-turbo");
  });

  it.each([
    ["soniox", "stt-rt-v6", SONIOX_KEY],
    ["elevenlabs", "scribe_v3_live", ELEVENLABS_KEY],
    ["vercel", "microsoft/mai-transcribe-2-streaming", VERCEL_KEY],
  ] as const)("refuses %s live model %s on the recorded route without sending its id", async (provider, model, key) => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, provider, key);
    saveDictationChoice(learner.id, { provider, model });

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatchObject({ code: "model_not_selected" });
    expect(fetchMock).not.toHaveBeenCalled();
    expectModelNeverSent(model);
  });

  it("transcribes a Mac upload longer than 60 seconds", async () => {
    const { saveProviderKey } = await import("@/server/models/key-store");
    const learner = byokLearner();
    saveProviderKey(learner.id, "groq", "groq-long-dictation-fixture");
    saveDictationChoice(learner.id, { provider: "groq", model: "whisper-large-v3-turbo" });

    // 61 seconds at 16 kHz stays under the 3 MB upload cap, so only the
    // duration limit stands between this upload and the provider. The limit is
    // removed from dictation only; the practice WAV cap stays as it is.
    const response = await upload(makeWav({ seconds: 61 }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.rawText).toBe(MOCK_TRANSCRIPT);
    expect(body.durationSeconds).toBe(61);
    const groqCall = fetchMock.mock.calls.find(([url]) => String(url) === TRANSCRIPTION_URLS.groq);
    expect(groqCall).toBeDefined();
    expect((groqCall![1].body as FormData).get("model")).toBe("whisper-large-v3-turbo");
    expect(readDailyModelUsage(learner.id, { db: db() }).filter((row) => row.task === "dictation"))
      .toMatchObject([{ provider: "groq", requests: 1, audioSeconds: 61 }]);
  });
});
