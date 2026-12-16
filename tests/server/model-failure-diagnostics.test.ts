import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve, settle } from "@/server/budget";
import { chatWithRoute, MODEL_FAILURE_LOG_WINDOW_MS, resetModelFailureLog } from "@/server/budget/model-call";
import { loadConfig } from "@/server/config";
import { TaskModelUnavailableError } from "@/server/models/errors";
import { providerAccessForLearner, resolveTextRoute } from "@/server/models/access";
import { saveProviderKey } from "@/server/models/key-store";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { readDailyModelUsage } from "@/server/usage/counter";
import { createTempDb } from "./helpers/db";

// Replays the shape of a real day: the primary model answers 429 with a long
// Retry-After (its daily allowance is gone) and the saved fallback is the
// route that has to keep the task alive. Providers are fixtures; nothing here
// reaches a network.

const GROQ_KEY = "groq-diagnostic-credential-123456";
const OPENROUTER_KEY = ["sk", "or", "v1", "diagnostics".repeat(4)].join("-");
const SECRET = Buffer.alloc(32, 9);
const NOW = new Date();
const DAY = NOW.toISOString().slice(0, 10);
const config = loadConfig({
  META_API_KEY: "hosted-meta-key",
  OPENROUTER_API_KEY: ["sk", "or", "v1", "hosted-test".repeat(4)].join("-"),
});
const chat = {
  model: "ignored-until-dispatch",
  messages: [{ role: "user" as const, content: "PRIVATE LEARNER SENTENCE" }],
  jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
  maxTokens: 4096,
  temperature: 0,
};

function usageBody(overrides: Record<string, unknown> = {}) {
  return {
    prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 },
    ...overrides,
  };
}

function answer(text: string, usage: Record<string, unknown> = usageBody()) {
  return Response.json({
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ text }) } }],
    usage,
  });
}

const limited = (retryAfterSeconds?: number, status = 429) => Response.json(
  { error: { message: "PROVIDER BODY TEXT" } },
  { status, ...(retryAfterSeconds === undefined ? {} : { headers: { "Retry-After": String(retryAfterSeconds) } }) },
);

function setup(primary: "groq" | "openrouter", fallback: "groq" | "openrouter") {
  const temp = createTempDb();
  const learner = createByokSession({ db: temp.db, now: NOW }).learner;
  // A different key per test keeps the in-memory pause memory apart.
  const suffix = crypto.randomUUID().slice(0, 8);
  const keys = { groq: `${GROQ_KEY}-${suffix}`, openrouter: `${OPENROUTER_KEY}-${suffix}` };
  for (const [provider, key] of Object.entries(keys)) {
    saveProviderKey(learner.id, provider, key, {}, { db: temp.db, secret: SECRET, now: NOW });
  }
  const access = providerAccessForLearner(learner, { db: temp.db, secret: SECRET });
  const route = resolveTextRoute(access, config, "fast");
  const preferences = defaultModelPreferences();
  preferences.tasks.writing = {
    primary: { provider: primary, model: "openai/gpt-oss-120b" },
    fallback: { provider: fallback, model: "openai/gpt-oss-120b" },
  };
  saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
  const next = () => reserve({ learnerId: learner.id, kind: "proofread", role: "proofread",
    requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
  return { temp, learner, route, next };
}

async function failure(state: ReturnType<typeof setup>) {
  const reservation = state.next();
  try {
    return await chatWithRoute(chat, state.route, config, { reservation, db: state.temp.db, now: NOW })
      .then(() => null, (error: unknown) => error);
  } finally {
    settle(reservation.id, 0, { db: state.temp.db, now: NOW });
  }
}

beforeEach(() => resetModelFailureLog());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a refused task waits only until the first route could answer again", () => {
  it("does not hold the task for the fallback's long pause when the primary recovers in a minute", async () => {
    const state = setup("groq", "openrouter");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(limited(60))
      .mockResolvedValueOnce(limited(3 * 3600)));
    try {
      const started = Date.now();
      const error = await failure(state);
      expect(error).toBeInstanceOf(TaskModelUnavailableError);
      const { retryAtMs, fallbackConfigured } = error as TaskModelUnavailableError;
      expect(fallbackConfigured).toBe(true);
      expect(retryAtMs).toBeGreaterThanOrEqual(started + 59_000);
      expect(retryAtMs).toBeLessThanOrEqual(Date.now() + 61_000);
    } finally {
      state.temp.cleanup();
    }
  });

  it("does not hold the task for the primary's daily pause when the fallback fails for a moment", async () => {
    const state = setup("groq", "openrouter");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(limited(20 * 3600))
      .mockResolvedValueOnce(limited(undefined, 503)));
    try {
      const error = await failure(state) as TaskModelUnavailableError;
      expect(error).toBeInstanceOf(TaskModelUnavailableError);
      expect(error.retryAtMs).toBeLessThanOrEqual(Date.now() + 61_000);
      expect(error.retryAtMs).toBeGreaterThan(Date.now());
    } finally {
      state.temp.cleanup();
    }
  });

  it("holds until the shorter of two stated delays when both routes name one", async () => {
    const state = setup("groq", "openrouter");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(limited(600))
      .mockResolvedValueOnce(limited(7200)));
    try {
      const error = await failure(state) as TaskModelUnavailableError;
      expect(error.retryAtMs).toBeGreaterThan(Date.now() + 590_000);
      expect(error.retryAtMs).toBeLessThanOrEqual(Date.now() + 601_000);
    } finally {
      state.temp.cleanup();
    }
  });

  it("keeps answering through the fallback while the primary's daily pause lasts", async () => {
    const state = setup("groq", "openrouter");
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(limited(20 * 3600))
      .mockResolvedValueOnce(answer("first"))
      .mockResolvedValueOnce(answer("second")));
    try {
      for (const text of ["first", "second"]) {
        const reservation = state.next();
        const result = await chatWithRoute(chat, state.route, config, { reservation, db: state.temp.db, now: NOW });
        expect(result.content).toContain(text);
        expect(result.answeredBy?.provider).toBe("openrouter");
        settle(reservation.id, 0, { db: state.temp.db, now: NOW });
      }
    } finally {
      state.temp.cleanup();
    }
  });
});

describe("failed model calls leave one content-free line", () => {
  function failureLines(warn: { mock: { calls: unknown[][] } }): string[] {
    return warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[gloss] model failed"));
  }

  it("names task, route, provider, status, code and retry delay for the primary and the fallback", async () => {
    const state = setup("groq", "openrouter");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(limited(3600))
      .mockResolvedValueOnce(limited(undefined, 503)));
    try {
      await failure(state);
      const lines = failureLines(warn);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(
        /^\[gloss\] model failed task=writing route=primary provider=groq status=429 code=http_429 retry_after_s=(3600|3599) suppressed=0$/,
      );
      expect(lines[1]).toBe(
        "[gloss] model failed task=writing route=fallback provider=openrouter status=503 code=openrouter_service_unavailable retry_after_s=- suppressed=0",
      );
      const everything = JSON.stringify(warn.mock.calls);
      for (const secret of ["PRIVATE LEARNER SENTENCE", "PROVIDER BODY TEXT", "credential", "sk-or"]) {
        expect(everything).not.toContain(secret);
      }
    } finally {
      state.temp.cleanup();
    }
  });

  it("writes the same failure at most once a minute and then counts what it held back", async () => {
    const state = setup("groq", "openrouter");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clock = vi.spyOn(Date, "now");
    const base = Date.now();
    clock.mockReturnValue(base);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => limited(undefined, 500)));
    try {
      for (let index = 0; index < 5; index += 1) await failure(state);
      // Two routes per request, one line each, for five requests.
      expect(failureLines(warn)).toHaveLength(2);
      clock.mockReturnValue(base + MODEL_FAILURE_LOG_WINDOW_MS + 1);
      await failure(state);
      const lines = failureLines(warn);
      expect(lines).toHaveLength(4);
      expect(lines[2]).toContain("route=primary");
      expect(lines[2]).toMatch(/suppressed=4$/);
      expect(lines[3]).toMatch(/suppressed=4$/);
    } finally {
      state.temp.cleanup();
    }
  });
});

describe("fallback answers are recorded in the learner's usage", () => {
  it.each([
    ["a total that does not match the parts", usageBody({ total_tokens: 999 })],
    ["a reasoning count above the completion count", usageBody({ completion_tokens_details: { reasoning_tokens: 500 } })],
    ["a cached count above the prompt count", usageBody({ prompt_tokens_details: { cached_tokens: 900 } })],
  ])("keeps the prompt and completion tokens of an answer with %s", async (_label, usage) => {
    const state = setup("groq", "openrouter");
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(limited(3600))
      .mockResolvedValueOnce(answer("fallback", usage)));
    try {
      const reservation = state.next();
      const result = await chatWithRoute(chat, state.route, config, { reservation, db: state.temp.db, now: NOW });
      expect(result.answeredBy?.provider).toBe("openrouter");
      settle(reservation.id, 0, { db: state.temp.db, now: NOW });
      const row = readDailyModelUsage(state.learner.id, { day: DAY, db: state.temp.db })
        .find((entry) => entry.provider === "openrouter");
      expect(row).toMatchObject({ requests: 1, inputTokens: 100, outputTokens: 20 });
    } finally {
      state.temp.cleanup();
    }
  });
});
