// What gloss sends to each provider, against stand-ins that refuse what the
// provider's own documentation refuses.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { setAiEnabled } from "@/server/budget";
import { resetModelFailureLog } from "@/server/budget/model-call";
import { getConfig } from "@/server/config";
import { cleanDictationFinal } from "@/server/dictation/service";
import { newId } from "@/server/ids";
import { providerAccessForLearner } from "@/server/models/access";
import { MODEL_CATALOG } from "@/server/models/catalog";
import { forgetRefusals } from "@/server/models/chat-request";
import { saveProviderKey } from "@/server/models/key-store";
import { saveTaskChoice } from "@/server/models/screen";
import { handleAddKey, handleCheckModel, handleTestKey } from "@/server/models/screen-handlers";
import { evaluatePracticeOutput } from "@/server/practice/output-evaluation";
import { proofread } from "@/server/proofread/service";
import { TEST_BYOK_KEY } from "./helpers/budgeted-model-call";
import { createTempDb, type TempDb } from "./helpers/db";
import { FAKE_TEXT_PROVIDERS, fakeProviders, UNKNOWN_MODELS, type FakeCall } from "./helpers/fake-providers";

// A shape every provider in the test accepts, and one it does not know.
const KEY = TEST_BYOK_KEY;
const WRONG_KEY = ["sk", "or", "v1", "wrong", "key", "1234567890"].join("-");
const SECRET = Buffer.alloc(32, 9);
const PROVIDERS = Object.keys(FAKE_TEXT_PROVIDERS);

let temp: TempDb;
let learner: ReturnType<typeof createByokSession>["learner"];
const options = () => ({ db: temp.db, secret: SECRET });
const put = (body: unknown) => new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(body) });

function install(answer?: (call: FakeCall) => Response | null) {
  const fake = fakeProviders({ keys: new Set([KEY]), answer });
  vi.stubGlobal("fetch", fake.fetcher);
  return fake;
}

function use(provider: string, model: string) {
  saveProviderKey(learner.id, provider, KEY, {}, options());
  for (const task of ["writing", "practice", "answers"] as const) saveTaskChoice(learner.id, task, { provider, model }, null, options());
}

const check = () => proofread(learner, { requestId: newId(), text: "I will recieve the report tomorrow." },
  { db: temp.db, now: new Date(), providerAccess: providerAccessForLearner(learner, options()) });
const grade = () => evaluatePracticeOutput({
  learnerId: learner.id, taskType: "use_in_sentence", target: "resolve", meaning: "find a solution to a problem",
  partOfSpeech: "verb", response: "I resolved the issue before Friday.",
}, { db: temp.db, now: new Date(), providerAccess: providerAccessForLearner(learner, options()) });
const cleanUp = () => cleanDictationFinal(learner.id, "i will send the report tomorrow",
  providerAccessForLearner(learner, options()), { db: temp.db, now: new Date(), config: getConfig() });
const addKey = async (provider: string, key = KEY) =>
  await (await handleAddKey(put({ key }), learner, provider, options())).json() as { ok: boolean; message?: string };
const checkModel = async (provider: string, model: string) =>
  await (await handleCheckModel(put({ task: "writing", provider, model }), learner, options())).json() as { ok: boolean; message: string };

beforeEach(() => {
  temp = createTempDb();
  learner = createByokSession({ db: temp.db }).learner;
  forgetRefusals();
  resetModelFailureLog();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  temp.cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const listed = MODEL_CATALOG.filter((model) => !model.tasks.includes("Dictation"));

describe("a model gloss lists", () => {
  it.each(listed.map((model) => [model.provider, model.model] as const))(
    "%s %s takes the key test, a check, a practice answer and a clean-up at the first try", async (provider, model) => {
      const fake = install();
      use(provider, model);
      expect(await (await handleTestKey(learner, provider, options())).json()).toEqual({ ok: true });
      expect(await checkModel(provider, model)).toEqual({ ok: true, message: "Works" });
      expect((await check()).suggestions.map((fix) => fix.replacement)).toContain("receive");
      expect((await grade()).verdict).toBeTruthy();
      expect(await cleanUp()).toBeTruthy();
      // Five jobs, five requests: nothing had to be repeated.
      expect(fake.chats()).toHaveLength(5);
      expect(new Set(fake.chats().map((call) => call.body.model))).toEqual(new Set([model]));
    });

  it.each(PROVIDERS)("%s accepts a new key only after a real answer", async (provider) => {
    const fake = install();
    expect(await addKey(provider)).toEqual({ ok: true });
    expect(fake.chats()).toHaveLength(1);
    const sent = fake.chats()[0]!.body;
    expect(sent.max_tokens ?? sent.max_completion_tokens).toBe(2048);
    expect(sent.response_format).toBeTruthy();
  });
});

describe("the text check asks for a light think", () => {
  // Hidden reasoning is most of the wait for an underline.
  it.each([
    ["meta", "muse-ember-1.1", { reasoning_effort: "minimal" }],
    ["openrouter", "meta/muse-ember-1.1", { reasoning: { effort: "minimal" } }],
    ["groq", "openai/gpt-oss-120b", { reasoning_effort: "low" }],
    ["openrouter", "openai/gpt-oss-120b", { reasoning: { effort: "low" } }],
  ])("%s %s", async (provider, model, effort) => {
    const fake = install();
    use(provider, model);
    expect((await check()).suggestions.map((fix) => fix.replacement)).toContain("receive");
    expect(fake.chats()).toHaveLength(1);
    expect(fake.chats()[0]!.body).toMatchObject(effort);
    expect(fake.chats()[0]!.body.max_tokens ?? fake.chats()[0]!.body.max_completion_tokens).toBe(4096);
  });
});

describe("a model gloss does not know", () => {
  it.each(PROVIDERS)("%s: is repeated once without what it refuses, then sent right at once", async (provider) => {
    const fake = install();
    const model = UNKNOWN_MODELS[provider]!;
    use(provider, model);
    expect((await check()).suggestions.map((fix) => fix.replacement)).toContain("receive");
    const first = fake.chats().length;
    expect(first).toBe(2);
    for (const call of fake.chats()) expect(call.body.max_tokens ?? call.body.max_completion_tokens).toBe(4096);
    // One reservation and one claim cover both requests, and Usage counts one.
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM usage_reservations").get()).toEqual({ n: 1 });
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM budget_dispatches").get()).toEqual({ n: 1 });
    expect(temp.db.prepare("SELECT SUM(requests) AS n FROM model_usage_daily").get()).toEqual({ n: 1 });

    expect((await grade()).verdict).toBeTruthy();
    expect(await cleanUp()).toBeTruthy();
    expect(await checkModel(provider, model)).toEqual({ ok: true, message: "Works" });
    expect(fake.chats()).toHaveLength(first + 3);
  });

  it("gets no temperature through OpenRouter, where one unlisted setting leaves no service", async () => {
    const fake = install();
    use("openrouter", "openai/gpt-6-luna");
    await check();
    expect(fake.chats()).toHaveLength(1);
    expect(fake.chats()[0]!.body).not.toHaveProperty("temperature");
    expect(fake.chats()[0]!.body.reasoning).toEqual({ effort: "low" });
  });

  it("is never repeated twice, and a refusal is not remembered as a rule", async () => {
    const fake = install((call) => call.url.endsWith("/chat/completions")
      ? Response.json({ error: { message: "reasoning_effort is not supported" } }, { status: 400 }) : null);
    use("groq", "custom/groq-plain");
    await expect(check()).rejects.toMatchObject({ status: 400 });
    expect(fake.chats()).toHaveLength(2);
    expect(fake.chats()[1]!.body).not.toHaveProperty("reasoning_effort");
    await expect(check()).rejects.toMatchObject({ status: 400 });
    expect(fake.chats()[2]!.body).toHaveProperty("reasoning_effort");
  });

  it("is not repeated when AI is switched off in between", async () => {
    const fake = install((call) => {
      if (!call.url.endsWith("/chat/completions")) return null;
      setAiEnabled(false, { db: temp.db });
      return Response.json({ error: { message: "reasoning_effort is not supported" } }, { status: 400 });
    });
    use("groq", "custom/groq-plain");
    await expect(check()).rejects.toMatchObject({ name: "AiDisabledError" });
    expect(fake.chats()).toHaveLength(1);
  });
});

describe("a listed model", () => {
  it("is not repeated after an unclear refusal", async () => {
    const fake = install((call) => call.url.endsWith("/chat/completions")
      ? Response.json({ error: { message: "Something is wrong" } }, { status: 400 }) : null);
    use("groq", "openai/gpt-oss-120b");
    await expect(check()).rejects.toMatchObject({ status: 400 });
    expect(fake.chats()).toHaveLength(1);
  });

  it("is repeated without a setting that the provider names", async () => {
    let refused = false;
    const fake = install((call) => {
      if (refused || !call.url.endsWith("/chat/completions")) return null;
      refused = true;
      return Response.json({ error: { message: "Unsupported value", param: "temperature" } }, { status: 400 });
    });
    use("groq", "openai/gpt-oss-120b");
    await check();
    expect(fake.chats()).toHaveLength(2);
    expect(fake.chats()[0]!.body.temperature).toBe(0);
    expect(fake.chats()[1]!.body).not.toHaveProperty("temperature");
    expect(fake.chats()[1]!.body.response_format).toMatchObject({ type: "json_schema" });
  });
});

describe("the reason a key or a model does not work", () => {
  const CREDIT = "This provider has no credit available.";
  const BUSY = "This provider is getting too many requests from this key.";
  const AWAY = "This provider is unreachable right now.";
  const NO_ACCESS = "This key cannot access the model.";

  it.each(PROVIDERS)("%s: a wrong key is called a wrong key", async (provider) => {
    install();
    expect(await addKey(provider, WRONG_KEY)).toEqual({ ok: false, message: "That key did not work." });
  });

  it.each(PROVIDERS)("%s: a model that is not there is called that, for the key test and the model check", async (provider) => {
    install();
    use(provider, "no-such-model");
    const closed = provider === "deepseek" || provider === "openrouter"
      // Neither gives a code for it: DeepSeek documents only "invalid format".
      ? "This model does not answer in the format gloss needs." : NO_ACCESS;
    expect(await checkModel(provider, "no-such-model")).toEqual({ ok: false, message: closed });
    expect(await (await handleTestKey(learner, provider, options())).json()).toEqual({ ok: false, message: closed });
  });

  it.each([
    ["openai", 429, { error: { code: "credit_balance_exhausted" } }, CREDIT],
    ["openai", 429, { error: { type: "insufficient_quota" } }, CREDIT],
    ["openai", 429, { error: { code: "project_spend_limit_exceeded" } }, CREDIT],
    ["openai", 429, { error: { code: "rate_limit_exceeded" } }, BUSY],
    ["openai", 503, { error: { code: "server_overloaded" } }, AWAY],
    ["groq", 400, { error: { code: "blocked_api_access" } }, CREDIT],
    ["groq", 429, { error: { code: "rate_limit_exceeded" } }, BUSY],
    ["groq", 498, { error: { message: "Flex tier capacity exceeded" } }, AWAY],
    ["gemini-compatible", 402, [{ error: { code: 402, status: "RESOURCE_EXHAUSTED" } }], CREDIT],
    ["gemini-compatible", 429, { error: { code: "quota_exceeded" } }, BUSY],
    ["gemini-compatible", 403, { error: { code: 403, status: "PERMISSION_DENIED" } }, NO_ACCESS],
    ["cerebras", 402, { message: "Payment required" }, CREDIT],
    ["cerebras", 429, { message: "Too many requests" }, BUSY],
    ["mistral", 402, { code: "2300", message: "No active subscription" }, CREDIT],
    ["mistral", 429, { code: "1300", message: "Rate limit exceeded" }, BUSY],
    ["deepseek", 402, { error: { message: "Insufficient Balance" } }, CREDIT],
    ["deepseek", 429, { error: { message: "Rate limit reached" } }, BUSY],
    ["meta", 402, { error: { code: "billing_not_configured" } }, CREDIT],
    ["meta", 503, { error: { type: "server_error" } }, AWAY],
    ["openrouter", 402, { error: { code: 402, metadata: { limit_source: "openrouter_credits" } } }, CREDIT],
    ["openrouter", 402, { error: { code: 402, metadata: { limit_source: "openrouter_in_flight_budget" } } }, BUSY],
    ["openrouter", 403, { error: { code: 403, metadata: { limit_source: "openrouter_workspace_budget" } } }, CREDIT],
    ["openrouter", 429, { error: { code: 429 } }, BUSY],
  ] as const)("%s %i %j", async (provider, status, body, message) => {
    install((call) => call.url.endsWith("/chat/completions") ? Response.json(body, { status }) : null);
    expect(await addKey(provider)).toEqual({ ok: false, message });
  });
});

describe("the stand-ins", () => {
  // A stand-in that accepts everything would prove nothing.
  const messages = [{ role: "user", content: "Reply in json." }];
  const schema = { type: "json_schema", json_schema: { name: "model_check", strict: true, schema: {
    type: "object", properties: { list: { type: "array", maxItems: 2, items: { type: "string" } } }, required: ["list"] } } };
  it.each([
    ["groq", { model: "openai/gpt-oss-120b", max_completion_tokens: 2048, reasoning_effort: "minimal" }],
    ["groq", { model: "custom/groq-plain", max_completion_tokens: 2048, response_format: schema }],
    ["openai", { model: "gpt-6-luna", max_tokens: 2048 }],
    ["openai", { model: "gpt-6-luna", max_completion_tokens: 2048, temperature: 0 }],
    ["openai", { model: "gpt-4.1-mini", max_completion_tokens: 2048, reasoning_effort: "low" }],
    ["gemini-compatible", { model: "gemini-3.8-flash", max_tokens: 2048, reasoning_effort: "minimal" }],
    ["cerebras", { model: "gpt-oss-120b", max_completion_tokens: 2048, response_format: schema }],
    ["mistral", { model: "mistral-small-latest", max_tokens: 2048, reasoning_effort: "low" }],
    ["deepseek", { model: "deepseek-flash", max_tokens: 2048, response_format: schema }],
    ["meta", { model: "muse-spark-1.3", max_tokens: 2048, reasoning_effort: "none" }],
    ["openrouter", { model: "openai/gpt-6-luna", max_tokens: 2048, temperature: 0, provider: { require_parameters: true } }],
  ])("%s refuses %j", async (provider, body) => {
    const fake = fakeProviders({ keys: new Set([KEY]) });
    const address = { openrouter: "https://openrouter.ai/api/v1", deepseek: "https://api.deepseek.com" }[provider] ??
      `https://${FAKE_TEXT_PROVIDERS[provider]!.host}/v1`;
    const answer = await fake.fetcher(`${address}/chat/completions`, {
      method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: JSON.stringify({ messages, ...body }) });
    expect(answer.ok).toBe(false);
  });
});
