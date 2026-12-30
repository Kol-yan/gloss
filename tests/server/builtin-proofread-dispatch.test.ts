import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltinConnection } from "@/server/models/builtin/process";

const runtime = vi.hoisted(() => ({
  baseUrl: "http://127.0.0.1:44991/v1",
  apiKey: "fixture".repeat(5),
  withBuiltinModel: vi.fn(),
  ownsBuiltinConnection: vi.fn(),
}));

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
vi.mock("@/server/models/builtin/availability", () => ({ builtinExecutable: () => "/fixture/server", hasBuiltinRuntime: () => true }));
vi.mock("@/server/models/builtin/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/models/builtin/server")>();
  return {
    ...original,
    withBuiltinModel: runtime.withBuiltinModel,
    ownsBuiltinConnection: runtime.ownsBuiltinConnection,
  };
});

import { POST as detailsRoute } from "@/app/api/proofread/details/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { createByokSession } from "@/server/auth/byok";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db";
import { ModelNotConfiguredError } from "@/server/models/errors";
import {
  fundingSource,
  providerAccessForLearner,
  resolveProviderAccess,
  resolveTextRoute,
} from "@/server/models/access";
import { BUILTIN_MODELS, BUILTIN_PROVIDER } from "@/server/models/builtin/catalog";
import { saveProviderKey } from "@/server/models/key-store";
import { selectDictationCleanupRoute } from "@/server/budget/model-call";
import { buildSettingsView, saveTaskChoice, settleChoices } from "@/server/models/screen";
import { defaultModelPreferences, readModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { selectTextModelRoute } from "@/server/models/dispatch";
import { fetchMock, installApp, login, requestHeaders, session, chatReply, proofreadReply } from "./helpers/app";

installApp();

const ENGINE = "http://127.0.0.1:43180";
const MODEL = BUILTIN_MODELS[0]!;
const CLOUD_KEY = `sk-or-v1-${"fixture".repeat(8)}`;
const ORIGINAL = "We will recieve a new shipment tomorrow.";
const CORRECTED = "We will receive a new shipment tomorrow.";

function preferences() {
  const value = defaultModelPreferences();
  value.tasks.writing = {
    primary: { provider: BUILTIN_PROVIDER, model: MODEL.id },
    fallback: { provider: "openrouter", model: "openai/gpt-oss-120b" },
  };
  return value;
}

function post(route: (request: Request) => Promise<Response>, body: unknown) {
  return route(new Request(`${ENGINE}/api/test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

beforeEach(() => {
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
  vi.stubEnv("GLOSSY_PUBLIC_URL", ENGINE);
  vi.stubEnv("GLOSSY_MODEL_MOCK", "false");
  vi.stubEnv("GLOSSY_KEY_SECRET", "fixture-only-key-material-0123456789");
  requestHeaders.values = new Headers({ host: "localhost:3000" });
  runtime.withBuiltinModel.mockReset();
  runtime.ownsBuiltinConnection.mockReset();
  runtime.withBuiltinModel.mockImplementation(async (
    _id: string,
    use: (connection: BuiltinConnection) => Promise<unknown>,
    signal?: AbortSignal,
  ) => {
    const lifetime = new AbortController().signal;
    return use({
      baseUrl: runtime.baseUrl,
      apiKey: runtime.apiKey,
      signal: signal ? AbortSignal.any([lifetime, signal]) : lifetime,
    });
  });
  runtime.ownsBuiltinConnection.mockImplementation((id: string, baseUrl: string | undefined, apiKey: string) =>
    id === MODEL.id && baseUrl === runtime.baseUrl && apiKey === runtime.apiKey);
});

afterEach(() => {
  session.cookie = undefined;
  vi.unstubAllEnvs();
});

describe("saved builtin Writing proofread dispatch", () => {
  it("uses only the owned runtime connection for short proofread and lazy details, even with a saved cloud key", async () => {
    const redemption = createEmbeddedLocalSession({ config: getConfig() });
    const learnerId = redemption.learner.id;
    session.cookie = redemption.sessionToken;
    saveProviderKey(learnerId, "openrouter", CLOUD_KEY);
    saveModelPreferences(learnerId, preferences());

    fetchMock.mockResolvedValueOnce(chatReply(CORRECTED, null));
    const checked = await post(proofreadRoute, { text: ORIGINAL, requestId: crypto.randomUUID() });
    expect(checked.status).toBe(200);
    expect((await checked.json()).suggestions).toMatchObject([{ replacement: "receive" }]);

    fetchMock.mockResolvedValueOnce(chatReply(JSON.stringify({
      reason: "This corrects the spelling.", rewrite_text: "", rewrite_reason: "",
    }), null));
    const details = await post(detailsRoute, { original: ORIGINAL, corrected: CORRECTED, knownEpoch: 0 });
    expect(details.status).toBe(200);
    expect(await details.json()).toEqual({ reason: "This corrects the spelling." });

    expect(runtime.withBuiltinModel).toHaveBeenCalledTimes(2);
    expect(runtime.withBuiltinModel.mock.calls.map(([id]) => id)).toEqual([MODEL.id, MODEL.id]);
    expect(runtime.ownsBuiltinConnection).toHaveBeenCalledWith(MODEL.id, runtime.baseUrl, runtime.apiKey);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `${runtime.baseUrl}/chat/completions`, `${runtime.baseUrl}/chat/completions`,
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${runtime.apiKey}`);
      expect(String(init.body)).not.toContain(CLOUD_KEY);
    }
    expect(fetchMock.mock.calls.every(([url]) => String(url) !== "https://openrouter.ai/api/v1/chat/completions")).toBe(true);
    expect(fundingSource(learnerId, getDb())).toBe("byok");
  });

  it("keeps a saved cloud fallback idle when the explicitly selected builtin model is missing", async () => {
    const redemption = createEmbeddedLocalSession({ config: getConfig() });
    session.cookie = redemption.sessionToken;
    saveProviderKey(redemption.learner.id, "openrouter", CLOUD_KEY);
    saveModelPreferences(redemption.learner.id, preferences());
    const { BuiltinModelError } = await import("@/server/models/builtin/server");
    runtime.withBuiltinModel.mockRejectedValueOnce(new BuiltinModelError("missing"));

    const response = await post(proofreadRoute, {
      text: "We has five chairs in the office.", requestId: crypto.randomUUID(),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: "builtin_model_unavailable", message: "Download the model for Writing in Settings, Models." },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks the chosen fallback while the disk with the models is away", async () => {
    const redemption = createEmbeddedLocalSession({ config: getConfig() });
    session.cookie = redemption.sessionToken;
    saveProviderKey(redemption.learner.id, "openrouter", CLOUD_KEY);
    saveModelPreferences(redemption.learner.id, preferences());
    const { BuiltinModelError } = await import("@/server/models/builtin/server");
    const away = new BuiltinModelError("unavailable", "Disk is not connected.");
    runtime.withBuiltinModel.mockRejectedValue(away);

    fetchMock.mockResolvedValueOnce(proofreadReply([{ sentence_index: 0, corrected: "We have five chairs in the office.", changes: [] }]));
    const checked = await post(proofreadRoute, { text: "We has five chairs in the office.", requestId: crypto.randomUUID() });
    expect(checked.status).toBe(200);
    expect((await checked.json()).suggestions).toMatchObject([{ replacement: "have" }]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);

    // Without a fallback the person reads what to do, and nothing is sent.
    fetchMock.mockClear();
    const alone = preferences();
    delete (alone.tasks.writing as { fallback?: unknown }).fallback;
    saveModelPreferences(redemption.learner.id, alone);
    const refused = await post(proofreadRoute, { text: "We has six chairs in the office.", requestId: crypto.randomUUID() });
    expect(refused.status).toBe(503);
    expect((await refused.json()).error.message).toBe("Disk is not connected.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not edit dictation with a model on this Mac, also with a key for speech only", () => {
    const { learner } = createEmbeddedLocalSession({ config: getConfig() });
    saveProviderKey(learner.id, "soniox", "fixture-speech-only-key");
    saveModelPreferences(learner.id, preferences());
    const access = providerAccessForLearner(learner);
    expect(() => selectDictationCleanupRoute(access, getConfig(), getDb(), null)).toThrow(ModelNotConfiguredError);
  });

  it("keeps the model on this Mac when a key is added, and when only its fallback changes", () => {
    const { learner } = createEmbeddedLocalSession({ config: getConfig() });
    const primary = { provider: BUILTIN_PROVIDER, model: MODEL.id };
    const alone = defaultModelPreferences();
    alone.tasks.writing = { primary };
    saveModelPreferences(learner.id, alone);
    saveProviderKey(learner.id, "openrouter", CLOUD_KEY);
    settleChoices(learner.id);
    expect(buildSettingsView(learner.id).tasks.writing.selected).toEqual(primary);
    const backup = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    saveTaskChoice(learner.id, "writing", primary, backup);
    expect(readModelPreferences(learner.id).tasks.writing).toEqual({ primary, fallback: backup });
    // Only its own action, which checks the file, chooses another one.
    expect(() => saveTaskChoice(learner.id, "writing", { ...primary, model: BUILTIN_MODELS[1]!.id }, null)).toThrow();
    expect(() => saveTaskChoice(learner.id, "practice", primary, null)).toThrow();
  });

  it("does not grant builtin to hosted, imported BYOK, or browser-key access", () => {
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "false");
    vi.stubEnv("GLOSSY_PUBLIC_URL", "https://gloss.example");

    const hosted = login();
    saveModelPreferences(hosted.learner.id, preferences());
    const hostedAccess = resolveProviderAccess(hosted.learner.id, {
      provider: BUILTIN_PROVIDER, learnerId: hosted.learner.id,
    });
    expect(hostedAccess.provider).toBe("meta");

    const imported = createByokSession();
    saveProviderKey(imported.learner.id, "openrouter", CLOUD_KEY);
    saveModelPreferences(imported.learner.id, preferences());
    const storedAccess = providerAccessForLearner(imported.learner);
    const storedRoute = resolveTextRoute(storedAccess, getConfig(), "fast");
    expect(() => selectTextModelRoute(storedRoute, "proofread", "byok", getDb()))
      .toThrow(ModelNotConfiguredError);

    const browserAccess = resolveProviderAccess(imported.learner.id, {
      provider: "openrouter", apiKey: CLOUD_KEY, learnerId: imported.learner.id, fromBrowser: true,
    });
    const browserRoute = resolveTextRoute(browserAccess, getConfig(), "fast");
    expect(selectTextModelRoute(browserRoute, "proofread", "byok", getDb()).primary.provider).toBe("openrouter");
    expect(runtime.withBuiltinModel).not.toHaveBeenCalled();
  });
});
