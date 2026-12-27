import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as mockProvider from "@/server/models/mock-provider";
import { createByokSession } from "@/server/auth/byok";
import { reserve, settle } from "@/server/budget";
import { chatWithRoute } from "@/server/budget/model-call";
import { loadConfig } from "@/server/config";
import { providerAccessForLearner, resolveProviderAccess, resolveTextRoute } from "@/server/models/access";
import { getProviderDescriptor, MODEL_CATALOG, PROVIDER_CATALOG } from "@/server/models/catalog";
import { saveProviderKey } from "@/server/models/key-store";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { handleAddKey, handleGetSettings } from "@/server/models/screen-handlers";
import { createTempDb } from "./helpers/db";

const NOW = new Date();
const KEY_SECRET = Buffer.alloc(32, 11);
const OPENROUTER_KEY = `sk-or-v1-${"r".repeat(20)}`;
const CONFIG = { ...loadConfig({ OPENROUTER_API_KEY: `sk-or-v1-${"h".repeat(20)}` }), modelMock: true };
const JSON_SCHEMA = {
  name: "proofread_sentences",
  schema: {
    type: "object",
    properties: { corrections: { type: "array" }, improvements: { type: "array" } },
    required: ["corrections", "improvements"],
    additionalProperties: false,
  },
};

const WRITING_CALL = {
  model: "unused-before-route-selection",
  messages: [
    { role: "system" as const, content: "Proofread the sentences and return the required JSON." },
    { role: "user" as const, content: "<text>\n[0] I recieved the update.\n</text>" },
  ],
  jsonSchema: JSON_SCHEMA,
  maxTokens: 4096,
};

const PRACTICE_CALL = {
  ...WRITING_CALL,
  messages: [
    { role: "system" as const, content: "Evaluate the learner's practice answer and return the required JSON." },
    { role: "user" as const, content: "Target expression: resolve\n<answer>\nI resolve the issue.\n</answer>" },
  ],
};

function keyFor(provider: string): string {
  return provider === "openrouter" ? OPENROUTER_KEY : `model-route-test-${provider}-key-123456`;
}

beforeEach(() => vi.stubEnv("GLOSSY_MODEL_MOCK", "true"));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("catalog text models on budgeted routes", () => {
  it("runs every listed writing and practice model through the mock provider", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    const textModels = MODEL_CATALOG.filter((model) =>
      model.features.length === 0 && !model.tasks.includes("Dictation"));
    const textTasks = ["Writing", "Practice"] as const;
    for (const model of textModels) expect(model.tasks).toEqual(textTasks);
    const providers = [...new Set(textModels.map((model) => model.provider))];
    const mockCalls = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      for (const provider of PROVIDER_CATALOG.filter((item) => providers.includes(item.id))) {
        saveProviderKey(learner.id, provider.id, keyFor(provider.id), {}, { db: temp.db, secret: KEY_SECRET, now: NOW });
      }
      const access = providerAccessForLearner(learner, { db: temp.db, secret: KEY_SECRET });
      const initialRoute = resolveTextRoute(access, CONFIG, "fast");
      let routeCount = 0;

      for (const model of textModels) {
        for (const task of textTasks) {
          const preferences = defaultModelPreferences();
          const settingsTask = task === "Writing" ? "writing" : "practice";
          preferences.tasks[settingsTask].primary = { provider: model.provider, model: model.model };
          saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
          const role = task === "Writing" ? "proofread" : "practice_output";
          const reservation = reserve({
            learnerId: learner.id,
            kind: task === "Writing" ? "proofread" : "evaluate",
            role,
            requestId: crypto.randomUUID(),
            units: 1,
            maxCostMicros: 0,
          }, { db: temp.db, now: NOW, config: CONFIG });
          const input = task === "Writing" ? WRITING_CALL : PRACTICE_CALL;
          const result = await chatWithRoute(input, initialRoute, CONFIG, { reservation, db: temp.db, now: NOW });
          expect(result.answeredBy).toEqual({ provider: model.provider, model: model.model });
          expect(result.content).toContain("corrections");
          const [url, init] = mockCalls.mock.calls.at(-1)!;
          expect(url).toBe(`${getProviderDescriptor(model.provider)!.baseUrl}/chat/completions`);
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          expect(body.model).toBe(model.model);
          if (model.provider === "deepseek") {
            expect(body.response_format).toEqual({ type: "json_object" });
            expect(body.messages).toContainEqual(expect.objectContaining({
              role: "system",
              content: expect.stringContaining(JSON.stringify(JSON_SCHEMA.schema)),
            }));
          }
          settle(reservation.id, 0, { db: temp.db, now: NOW, config: CONFIG });
          routeCount += 1;
        }
      }

      expect(mockCalls).toHaveBeenCalledTimes(routeCount);
      expect(routeCount).toBe(textModels.length * textTasks.length);
    } finally {
      temp.cleanup();
    }
  });

  it("runs discovered OpenAI-compatible models from More through writing and practice reservations", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    const model = "tenant/text-model";
    const baseUrl = "https://gateway.example.com/v1";
    const customKey = "custom-route-test-key-123456";
    const keyTestCalls: string[] = [];
    const options = {
      db: temp.db,
      secret: KEY_SECRET,
      resolver: async () => ["93.184.216.34"],
      fetcher: async (url: string, init: RequestInit) => {
        keyTestCalls.push(`${url}|${new Headers(init.headers).get("authorization")}`);
        return Response.json({ data: [{ id: model }] });
      },
    };
    const mockCalls = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const added = await handleAddKey(new Request("http://localhost/api", {
        method: "PUT", body: JSON.stringify({ key: customKey, name: "Private gateway", address: baseUrl }),
      }), learner, "custom", options);
      expect(await added.json()).toEqual({ ok: true });
      expect(keyTestCalls).toEqual([`${baseUrl}/models|Bearer ${customKey}`]);
      expect(mockCalls).toHaveBeenCalledTimes(1);
      expect(mockCalls.mock.calls[0]?.[0]).toBe(`${baseUrl}/chat/completions`);
      expect(JSON.parse(String(mockCalls.mock.calls[0]?.[1]?.body))).toMatchObject({
        model, max_tokens: 2048,
      });

      const view = await handleGetSettings(learner, options).json() as {
        providers: Array<{ id: string; more: boolean }>;
        tasks: { writing: { models: Array<{ provider: string; model: string }> };
          practice: { models: Array<{ provider: string; model: string }> } };
      };
      expect(view.providers.filter((provider) => provider.id === "custom")).toMatchObject([{ id: "custom", more: true }]);
      expect(view.tasks.writing.models).toContainEqual(expect.objectContaining({ provider: "custom", model }));
      expect(view.tasks.practice.models).toContainEqual(expect.objectContaining({ provider: "custom", model }));

      const access = resolveProviderAccess(learner.id,
        providerAccessForLearner(learner, { db: temp.db, secret: KEY_SECRET }), temp.db);
      for (const task of ["Writing", "Practice"] as const) {
        const tier = task === "Writing" ? "fast" : "smart";
        const route = resolveTextRoute(access, CONFIG, tier);
        const role = task === "Writing" ? "proofread" : "practice_output";
        const reservation = reserve({
          learnerId: learner.id,
          kind: task === "Writing" ? "proofread" : "evaluate",
          role,
          requestId: crypto.randomUUID(),
          units: 1,
          maxCostMicros: 0,
        }, { db: temp.db, now: NOW, config: CONFIG });
        try {
          const result = await chatWithRoute(task === "Writing" ? WRITING_CALL : PRACTICE_CALL,
            route, CONFIG, { reservation, db: temp.db, now: NOW });
          expect(result.answeredBy).toEqual({ provider: "custom", model });
          const [url, init] = mockCalls.mock.calls.at(-1)!;
          expect(url).toBe(`${baseUrl}/chat/completions`);
          expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${customKey}`);
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          expect(body.model).toBe(model);
        } finally {
          settle(reservation.id, 0, { db: temp.db, now: NOW, config: CONFIG });
        }
      }
      expect(mockCalls).toHaveBeenCalledTimes(3);
    } finally {
      temp.cleanup();
    }
  });

  it("keeps the discovered custom address when the default route is another provider", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    const model = "tenant/text-model";
    const baseUrl = "https://gateway.example.com/v1";
    const customKey = "custom-route-test-key-123456";
    const groqKey = "groq-route-test-key-123456789012";
    const options = {
      db: temp.db,
      secret: KEY_SECRET,
      resolver: async () => ["93.184.216.34"],
      fetcher: async (url: string, init: RequestInit) => {
        if (String(url) === `${baseUrl}/models`) return Response.json({ data: [{ id: model }] });
        throw new Error(`unexpected fetch ${String(url)}`);
      },
    };
    const mockCalls = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      saveProviderKey(learner.id, "groq", groqKey, {}, { db: temp.db, secret: KEY_SECRET, now: NOW });
      const added = await handleAddKey(new Request("http://localhost/api", {
        method: "PUT", body: JSON.stringify({ key: customKey, name: "Private gateway", address: baseUrl }),
      }), learner, "custom", options);
      expect(await added.json()).toEqual({ ok: true });
      expect(mockCalls).toHaveBeenCalledTimes(1);
      expect(mockCalls.mock.calls[0]?.[0]).toBe(`${baseUrl}/chat/completions`);
      expect(JSON.parse(String(mockCalls.mock.calls[0]?.[1]?.body))).toMatchObject({
        model, max_tokens: 2048,
      });

      const access = resolveProviderAccess(learner.id,
        providerAccessForLearner(learner, { db: temp.db, secret: KEY_SECRET }), temp.db);
      const initialRoute = resolveTextRoute(access, CONFIG, "fast");
      expect(initialRoute.provider).toBe("groq");
      for (const task of ["writing", "practice"] as const) {
        const preferences = defaultModelPreferences();
        preferences.tasks[task].primary = { provider: "custom", model };
        saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
        const role = task === "writing" ? "proofread" : "practice_output";
        const reservation = reserve({
          learnerId: learner.id,
          kind: task === "writing" ? "proofread" : "evaluate",
          role,
          requestId: crypto.randomUUID(),
          units: 1,
          maxCostMicros: 0,
        }, { db: temp.db, now: NOW, config: CONFIG });
        try {
          const result = await chatWithRoute(task === "writing" ? WRITING_CALL : PRACTICE_CALL,
            initialRoute, CONFIG, { reservation, db: temp.db, now: NOW });
          expect(result.answeredBy).toEqual({ provider: "custom", model });
          const [url, init] = mockCalls.mock.calls.at(-1)!;
          expect(url).toBe(`${baseUrl}/chat/completions`);
          expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${customKey}`);
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          expect(body.model).toBe(model);
        } finally {
          settle(reservation.id, 0, { db: temp.db, now: NOW, config: CONFIG });
        }
      }
      expect(mockCalls).toHaveBeenCalledTimes(3);
    } finally {
      temp.cleanup();
    }
  });
});
