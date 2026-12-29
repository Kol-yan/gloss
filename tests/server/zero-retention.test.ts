// Zero data retention at OpenRouter: which requests carry it, what the
// transport refuses, and what a person sees when no service qualifies.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve } from "@/server/budget";
import { chatWithRoute, transcribeWithAccess } from "@/server/budget/model-call";
import { sendProviderRequest, withBudgetedCall } from "@/server/budget/provider-request";
import { loadConfig } from "@/server/config";
import { providerAccessForLearner, resolveTextRoute, speechModel } from "@/server/models/access";
import { clearCheckResults } from "@/server/models/check-results";
import { MODEL_NOT_FOUND_PRIVATE_MESSAGE, NO_PRIVATE_SERVICE_MESSAGE } from "@/server/models/errors";
import { replaceEmbeddedProviderKeys, saveProviderKey } from "@/server/models/key-store";
import { readProviderOptions, saveProviderOptions, wantsZeroRetention } from "@/server/models/provider-options";
import { buildSettingsView } from "@/server/models/screen";
import {
  handleAddKey, handleCheckModel, handleGetSettingsWithDiscovery, handleRemoveKey, handleSaveProviderOptions, handleTestKey,
} from "@/server/models/screen-handlers";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { createTempDb } from "./helpers/db";
import { makeTestWav, TEST_BYOK_KEY } from "./helpers/budgeted-model-call";

const SECRET = Buffer.alloc(32, 7);
const NOW = new Date();
const PRIVATE = { zdr: true, data_collection: "deny" };
const schema = { name: "reply", schema: { type: "object" } };
const config = loadConfig({ OPENROUTER_API_KEY: ["sk", "or", "v1", "hosted-test".repeat(4)].join("-") });
const fetchMock = vi.fn();

let temp: ReturnType<typeof createTempDb>;
let learner: ReturnType<typeof createByokSession>["learner"];
const options = () => ({ db: temp.db, secret: SECRET, now: NOW });
const put = (body: unknown) => new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(body) });
const reply = (text = '{"reply":"ok"}') => Response.json({ choices: [{ finish_reason: "stop", message: { content: text } }] });
const noService = () => Response.json({ error: { code: 404, message: "No endpoints found matching your data policy" } }, { status: 404 });
const sent = (call = 0) => JSON.parse(String(fetchMock.mock.calls[call]![1].body)) as { model: string; provider?: Record<string, unknown> };
const turn = (on: boolean) => saveProviderOptions(learner.id, "openrouter", { zero_retention: on }, temp.db);

function choose(model: string, fallback?: { provider: string; model: string }) {
  const preferences = defaultModelPreferences();
  preferences.tasks.writing = { primary: { provider: "openrouter", model }, ...(fallback ? { fallback } : {}) };
  saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
}

async function chat() {
  const access = providerAccessForLearner(learner, options());
  const route = resolveTextRoute(access, config, "fast", temp.db);
  const reservation = reserve({ learnerId: learner.id, kind: "detect", role: "learning", requestId: crypto.randomUUID(),
    units: 1, maxCostMicros: 10_000 }, { db: temp.db, now: NOW, config });
  return chatWithRoute({ model: route.model, messages: [{ role: "user", content: "She go home." }], jsonSchema: schema,
    maxTokens: 2048, temperature: 0 }, route, config, { reservation, db: temp.db, now: NOW });
}

async function speak() {
  const access = providerAccessForLearner(learner, options());
  const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", role: "dictation_asr", requestId: crypto.randomUUID(),
    units: 1, maxCostMicros: 10_000 }, { db: temp.db, now: NOW, config });
  return transcribeWithAccess({ model: speechModel(access, config, temp.db), audio: makeTestWav(1), purpose: "dictation" }, access, config,
    { reservation, db: temp.db, now: NOW });
}

beforeEach(() => {
  temp = createTempDb();
  learner = createByokSession({ db: temp.db, now: NOW }).learner;
  saveProviderKey(learner.id, "openrouter", TEST_BYOK_KEY, {}, options());
  choose("openai/gpt-oss-120b");
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  clearCheckResults(learner.id);
  temp.cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("requests to OpenRouter", () => {
  it("are what they were while the switch is off", async () => {
    fetchMock.mockResolvedValueOnce(reply());
    await chat();
    expect(sent().provider).toEqual({ require_parameters: true });
    fetchMock.mockResolvedValueOnce(Response.json({ text: "Hello." }));
    await speak();
    expect(sent(1).provider).toEqual({ data_collection: "deny" });
  });

  it("carry the two fields for text, speech and the fallback while it is on", async () => {
    turn(true);
    choose("openai/gpt-oss-120b", { provider: "openrouter", model: "openai/gpt-oss-20b" });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 503 })).mockResolvedValueOnce(reply());
    await chat();
    expect(sent(1).model).toBe("openai/gpt-oss-20b");
    for (const call of [0, 1]) expect(sent(call).provider).toEqual({ require_parameters: true, ...PRIVATE });
    fetchMock.mockResolvedValueOnce(Response.json({ text: "Hello." }));
    await speak();
    expect(sent(2).provider).toEqual(PRIVATE);
  });

  it("carry them in both model tests, also for a model gloss has checked", async () => {
    turn(true);
    fetchMock.mockResolvedValueOnce(reply('{"answer":"yes"}'));
    const text = await handleCheckModel(put({ task: "writing", provider: "openrouter", model: "openai/gpt-oss-120b" }), learner, options());
    expect(await text.json()).toEqual({ ok: true, message: "Works" });
    expect(sent().provider).toEqual({ require_parameters: true, allow_fallbacks: false, ...PRIVATE });
    fetchMock.mockResolvedValueOnce(noService());
    const voice = await handleTestKey(learner, "openrouter", options(), "meta/muse-voice-transcribe-1.0");
    expect(await voice.json()).toEqual({ ok: false, message: NO_PRIVATE_SERVICE_MESSAGE });
    expect(sent(1).provider).toEqual(PRIVATE);
  });

  it.each([
    ["@preset/mine", "main"], ["@preset/mine", "fallback"],
    ["openai/gpt-oss-120b@preset/mine", "main"], ["openai/gpt-oss-120b@preset/mine", "fallback"],
  ])("are the same bytes with and without the switch for %s as the %s model", async (preset, place) => {
    if (place === "main") choose(preset);
    else choose("openai/gpt-oss-120b", { provider: "openrouter", model: preset });
    const bodies: string[] = [];
    for (const on of [false, true]) {
      turn(on);
      if (place === "fallback") fetchMock.mockResolvedValueOnce(new Response("{}", { status: 503 }));
      fetchMock.mockResolvedValueOnce(reply());
      await chat();
      bodies.push(String(fetchMock.mock.calls.at(-1)![1].body));
    }
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[0]!)).toMatchObject({ model: preset });
    expect(JSON.parse(bodies[0]!)).not.toHaveProperty("provider");
  });

  it("carry both fields for a plain fallback behind a preset", async () => {
    turn(true);
    choose("@preset/mine", { provider: "openrouter", model: "openai/gpt-oss-20b" });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 503 })).mockResolvedValueOnce(reply());
    await chat();
    expect(sent(0)).not.toHaveProperty("provider");
    expect(sent(1).provider).toEqual({ require_parameters: true, ...PRIVATE });
  });

  it.each([
    [true, { require_parameters: true }],
    [true, { require_parameters: true, zdr: true }],
    [true, { require_parameters: true, data_collection: "deny" }],
    [true, { require_parameters: true, zdr: false, data_collection: "deny" }],
    [true, { require_parameters: true, ...PRIVATE, sort: "price" }],
    [false, { require_parameters: true, ...PRIVATE }],
  ])("are refused before the network with the switch %s and %o", async (on, provider) => {
    turn(on);
    const reservation = reserve({ learnerId: learner.id, kind: "detect", role: "learning", requestId: crypto.randomUUID(),
      units: 1, maxCostMicros: 10_000 }, { db: temp.db, now: NOW, config });
    const model = "openai/gpt-oss-120b";
    await expect(withBudgetedCall(reservation.id, { db: temp.db, now: NOW, config, reservation, providerCall: {
      provider: "openrouter", operation: "chat", model, apiKey: TEST_BYOK_KEY,
      price: { kind: "text", inputUsdPerMTok: 0, outputUsdPerMTok: 0 }, priceKnown: false, jsonSchema: schema,
    } }, () => sendProviderRequest("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST", redirect: "error",
      headers: { Authorization: `Bearer ${TEST_BYOK_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Hi" }], max_tokens: 2048, reasoning: { enabled: true },
        response_format: { type: "json_schema", json_schema: { name: "reply", strict: true, schema: schema.schema } }, provider }),
    }, { timeoutMs: 1000, config }))).rejects.toThrow("not authorized");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("no service without storage", () => {
  it("is not asked again another way, and the model's row says why until it answers", async () => {
    turn(true);
    choose("openai/gpt-oss-120b", { provider: "openrouter", model: "openai/gpt-oss-20b" });
    fetchMock.mockResolvedValueOnce(noService());
    await expect(chat()).rejects.toMatchObject({ name: "ModelNoPrivateServiceError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const row = async () => {
      const view = await (await handleGetSettingsWithDiscovery(learner, { ...options(), fetcher: async () => new Response("", { status: 500 }) })).json();
      return view.tasks.writing.models.find((item: { model: string }) => item.model === "openai/gpt-oss-120b").checkResult;
    };
    expect(await row()).toEqual({ ok: false, message: NO_PRIVATE_SERVICE_MESSAGE });
    fetchMock.mockResolvedValueOnce(reply());
    await chat();
    expect(await row()).toBeUndefined();
  });
});

describe("404 while the switch is on", () => {
  const answer404 = (message: string) => Response.json({ error: { code: 404, message } }, { status: 404 });

  it("does not blame privacy for a preset that is gone", async () => {
    turn(true);
    choose("@preset/deleted");
    fetchMock.mockResolvedValueOnce(answer404("Preset not found"));
    await expect(chat()).rejects.toMatchObject({ name: "ModelHttpError", status: 404 });
  });

  it("says only what is true when the answer names no data policy", async () => {
    turn(true);
    fetchMock.mockResolvedValueOnce(answer404("No endpoints found for openai/gpt-oss-120b."));
    await expect(chat()).rejects.toMatchObject({ name: "ModelNoPrivateServiceError", reason: MODEL_NOT_FOUND_PRIVATE_MESSAGE });
  });

  it("stays an ordinary 404 while the switch is off", async () => {
    fetchMock.mockResolvedValueOnce(noService());
    await expect(chat()).rejects.toMatchObject({ name: "ModelHttpError", status: 404 });
  });
});

describe("the switch", () => {
  const view = () => buildSettingsView(learner.id, options()).providers;
  const shown = () => view().find((item) => item.id === "openrouter")!.options;

  it("is off at first, belongs to OpenRouter alone and is saved without the key", async () => {
    expect(shown()).toMatchObject([{ id: "zero_retention", label: "Zero data retention", on: false }]);
    expect(view().filter((item) => item.options).map((item) => item.id)).toEqual(["openrouter"]);
    const response = await handleSaveProviderOptions(put({ options: { zero_retention: true } }), learner, "openrouter", options());
    expect(response.status).toBe(200);
    expect(shown()![0]!.on).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    await handleSaveProviderOptions(put({ options: { zero_retention: false } }), learner, "openrouter", options());
    expect(shown()![0]!.on).toBe(false);
  });

  it("refuses names and providers it does not know", async () => {
    const save = (provider: string, body: unknown) => handleSaveProviderOptions(put(body), learner, provider, options());
    expect((await save("openrouter", { options: { train_on_me: true } })).status).toBe(400);
    expect((await save("groq", { options: { zero_retention: true } })).status).toBe(400);
    expect((await save("nobody", { options: {} })).status).toBe(404);
    expect((await handleAddKey(put({ key: TEST_BYOK_KEY, options: { nope: true } }), learner, "openrouter", options())).status).toBe(400);
  });

  it("is saved with a new key only when the key works, and goes with the key", async () => {
    fetchMock.mockResolvedValueOnce(reply('{"answer":"yes"}'));
    const add = (status: number) => handleAddKey(put({ key: TEST_BYOK_KEY, options: { zero_retention: true } }), learner, "openrouter",
      { ...options(), fetcher: async () => Response.json({ data: {} }, { status }) });
    expect(await (await add(401)).json()).toMatchObject({ ok: false });
    expect(wantsZeroRetention(learner.id, "openrouter", temp.db)).toBe(false);
    expect(await (await add(200)).json()).toMatchObject({ ok: true });
    // The check of the new key already keeps to the switch that comes with it.
    expect(sent().provider).toEqual({ require_parameters: true, ...PRIVATE });
    expect(wantsZeroRetention(learner.id, "openrouter", temp.db)).toBe(true);
    handleRemoveKey(learner, "openrouter", options());
    expect(readProviderOptions(learner.id, "openrouter", temp.db).size).toBe(0);
  });

  it("survives the Mac app writing its keys anew", () => {
    turn(true);
    temp.db.prepare("DELETE FROM learner_provider_keys").run();
    replaceEmbeddedProviderKeys(learner.id, [{ provider: "openrouter", key: TEST_BYOK_KEY, label: null, address: null, models: [],
      addedAt: NOW.toISOString() }], { ...options(), embeddedLocalMode: true });
    expect(wantsZeroRetention(learner.id, "openrouter", temp.db)).toBe(true);
  });
});
