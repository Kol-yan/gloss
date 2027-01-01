import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { PUT as choiceRoute } from "@/app/api/ai-settings/choice/route";
import { createByokSession } from "@/server/auth/byok";
import { loadConfig } from "@/server/config";
import { getDb } from "@/server/db";
import { sendProviderRequest } from "@/server/budget/provider-request";
import { saveProviderKey } from "@/server/models/key-store";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import type { MetaChatInput } from "@/server/models/meta";
import { fetchMock, installApp, proofreadReply, requestId, session } from "./helpers/app";
import { createBudgetedModelFixture } from "./helpers/budgeted-model-call";

installApp();

const LOCAL_SECRET = "test-only-launch-secret";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL_A = "openai/gpt-oss-120b";
const MODEL_B = "meta/muse-ember-1.1";
let counter = 0;

afterEach(() => {
  vi.unstubAllEnvs();
});

function embedded() {
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
  vi.stubEnv("GLOSSY_PUBLIC_URL", "http://127.0.0.1:43180");
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_SECRET", LOCAL_SECRET);
}

// A fresh BYOK learner and key per test: provider pauses are keyed by the
// credential, so a reused key would leak a pause between tests.
function setupByok() {
  embedded();
  const created = createByokSession();
  session.cookie = created.sessionToken;
  counter += 1;
  const key = ["sk", "or", "v1", `writing-retry-${counter}-abcdef`].join("-");
  saveProviderKey(created.learner.id, "openrouter", key, {}, { embeddedLocalMode: true });
  return { learner: created.learner, key };
}

function rateLimited() {
  return Response.json(
    { error: { code: 429, message: "provider body is not for the learner" } },
    { status: 429, headers: { "Retry-After": "60" } },
  );
}

function postProofread(headers: Record<string, string>, extra: Record<string, unknown> = {}) {
  counter += 1;
  return proofreadRoute(new Request("http://localhost:3000/api/proofread", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      requestId: requestId(),
      text: `Sentence number ${counter} for the retry check.`,
      ...extra,
    }),
  }));
}

const retryHeaders = (secret: string = LOCAL_SECRET) => ({
  "x-gloss-client": "desktop",
  "x-gloss-retry-writing": "1",
  "x-gloss-local-secret": secret,
});

describe("native writing Try again", () => {
  it("sends exactly one fetch on Try again and keeps the pause for the next auto check", async () => {
    setupByok();
    fetchMock.mockResolvedValueOnce(rateLimited());

    const first = await postProofread({ "x-gloss-client": "desktop" });
    expect(first.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The automatic check does not go out again before the deadline.
    const automatic = await postProofread({ "x-gloss-client": "desktop" });
    expect(automatic.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Try again: one real provider attempt, despite the pause.
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const retry = await postProofread(retryHeaders());
    expect(retry.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // The permit is spent and scoped to that request: the next automatic
    // check respects the pause again.
    const after = await postProofread({ "x-gloss-client": "desktop" });
    expect(after.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses the bypass without the bound secret, from another client, or without the retry header", async () => {
    setupByok();
    fetchMock.mockResolvedValueOnce(rateLimited());
    expect((await postProofread({ "x-gloss-client": "desktop" })).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const attempts: Record<string, string>[] = [
      retryHeaders("wrong-launch-secret-value"),
      { ...retryHeaders(), "x-gloss-client": "extension" },
      { "x-gloss-client": "desktop", "x-gloss-local-secret": LOCAL_SECRET },
    ];
    for (const headers of attempts) {
      expect((await postProofread(headers)).status).toBe(429);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    // A memory-only lookup never creates a permit and never fetches.
    counter += 1;
    const memoryText = `Sentence number ${counter} for the retry check.`;
    const memory = await postProofread(
      retryHeaders(),
      { memoryOnly: true, sentences: [memoryText], text: memoryText },
    );
    expect(memory.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The genuine Try again still works afterwards.
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    expect((await postProofread(retryHeaders())).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// Transport-level attempts for one provider/key/model pair. The pause map is
// process-wide, so these establish and observe the same pause the choice
// handler must clear.
const chatInput = (model: string): MetaChatInput => ({
  model,
  messages: [{ role: "user", content: "A bounded prompt." }],
  jsonSchema: { name: "reply", schema: { type: "object", properties: { reply: { type: "string" } } } },
  maxTokens: 2048,
});

function openRouterBody(model: string) {
  return {
    model,
    messages: chatInput(model).messages,
    max_tokens: 2048,
    reasoning: { enabled: true },
    response_format: {
      type: "json_schema",
      json_schema: { name: "reply", strict: true, schema: chatInput(model).jsonSchema.schema },
    },
    provider: { require_parameters: true },
  };
}

async function attemptModel(model: string, key: string) {
  const config = { ...loadConfig(process.env), modelMock: false };
  const fixture = createBudgetedModelFixture(chatInput(model), config, {
    provider: "openrouter",
    apiKey: key,
    fundingSource: "byok",
    db: getDb(),
  });
  try {
    return await fixture.run(() => sendProviderRequest(OPENROUTER_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(openRouterBody(model)),
    }, { timeoutMs: 1000, config }));
  } finally {
    fixture.cleanup();
  }
}

function chatReply() {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"reply":"ok"}' } }] });
}

async function establishPause(model: string, key: string) {
  fetchMock.mockResolvedValueOnce(rateLimited());
  await expect(attemptModel(model, key)).rejects.toMatchObject({ name: "ModelProviderPausedError" });
}

function putChoice(body: unknown) {
  return choiceRoute(new Request("http://localhost:3000/api/ai-settings/choice", {
    method: "PUT",
    headers: { "content-type": "application/json", "x-gloss-local-secret": LOCAL_SECRET },
    body: JSON.stringify(body),
  }));
}

describe("writing model change and the provider pause", () => {
  it("clears the pause of the newly selected writing model on the same key, only on an actual change", async () => {
    const { learner, key } = setupByok();
    const prefs = defaultModelPreferences();
    prefs.tasks.writing = { primary: { provider: "openrouter", model: MODEL_A } };
    saveModelPreferences(learner.id, prefs);

    await establishPause(MODEL_B, key);
    await expect(attemptModel(MODEL_B, key)).rejects.toMatchObject({ name: "ModelProviderPausedError" });
    const sent = fetchMock.mock.calls.length;

    // Choosing the paused model as the new writing primary lifts its pause.
    const saved = await putChoice({
      task: "writing",
      primary: { provider: "openrouter", model: MODEL_B },
      backup: null,
    });
    expect(saved.status).toBe(200);
    fetchMock.mockResolvedValueOnce(chatReply());
    await expect(attemptModel(MODEL_B, key)).resolves.toMatchObject({
      bodyText: expect.stringContaining('"choices"'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(sent + 1);

    // Saving the same choice again changes nothing and clears nothing.
    await establishPause(MODEL_B, key);
    const sentAgain = fetchMock.mock.calls.length;
    const unchanged = await putChoice({
      task: "writing",
      primary: { provider: "openrouter", model: MODEL_B },
      backup: null,
    });
    expect(unchanged.status).toBe(200);
    await expect(attemptModel(MODEL_B, key)).rejects.toMatchObject({ name: "ModelProviderPausedError" });
    expect(fetchMock).toHaveBeenCalledTimes(sentAgain);
  });

  it("clears a newly selected writing backup, but a practice change leaves the writing pause alone", async () => {
    const { learner, key } = setupByok();
    const prefs = defaultModelPreferences();
    prefs.tasks.writing = { primary: { provider: "openrouter", model: MODEL_B } };
    saveModelPreferences(learner.id, prefs);

    await establishPause(MODEL_A, key);
    const sent = fetchMock.mock.calls.length;
    await expect(attemptModel(MODEL_A, key)).rejects.toMatchObject({ name: "ModelProviderPausedError" });
    expect(fetchMock).toHaveBeenCalledTimes(sent);

    // A practice choice is another role: it must not lift the writing pause.
    const practice = await putChoice({
      task: "practice",
      primary: { provider: "openrouter", model: MODEL_A },
      backup: null,
    });
    expect(practice.status).toBe(200);
    await expect(attemptModel(MODEL_A, key)).rejects.toMatchObject({ name: "ModelProviderPausedError" });
    expect(fetchMock).toHaveBeenCalledTimes(sent);

    // Selecting it as the writing backup lifts its pause.
    const saved = await putChoice({
      task: "writing",
      primary: { provider: "openrouter", model: MODEL_B },
      backup: { provider: "openrouter", model: MODEL_A },
    });
    expect(saved.status).toBe(200);
    fetchMock.mockResolvedValueOnce(chatReply());
    await expect(attemptModel(MODEL_A, key)).resolves.toMatchObject({
      bodyText: expect.stringContaining('"choices"'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(sent + 1);
  });
});
