import { afterEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve, setAiEnabled, settle } from "@/server/budget";
import { chatWithRoute } from "@/server/budget/model-call";
import { loadConfig } from "@/server/config";
import { saveProviderKey } from "@/server/models/key-store";
import { providerAccessForLearner, resolveTextRoute } from "@/server/models/access";
import { MODEL_CHECK_SPEECH_ROLE_NAME } from "@/server/models/roles";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { readDailyModelUsage, readMonthlyRoleModelUsage } from "@/server/usage/counter";
import {
  logModelRequest,
  modelRequestClient,
  parseRetryAfterSeconds,
} from "@/server/usage/request-telemetry";
import { createTempDb } from "./helpers/db";

const MODEL_KEY_SECRET = Buffer.alloc(32, 7);
const NOW = new Date();
const DAY = NOW.toISOString().slice(0, 10);
const MONTH = DAY.slice(0, 7);
const config = loadConfig({
  META_API_KEY: "hosted-meta-key",
  OPENROUTER_API_KEY: ["sk", "or", "v1", "hosted-test".repeat(4)].join("-"),
});
const chat = {
  model: "ignored-until-dispatch",
  messages: [{ role: "user" as const, content: "Hello" }],
  jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
  maxTokens: 4096,
  temperature: 0,
};

function reasonedAnswer() {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
    text: "done",
  }) } }],
  usage: { prompt_tokens: 1700, completion_tokens: 300, total_tokens: 2000,
    prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 50 } } });
}

function plainAnswer() {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
    text: "done",
  }) } }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 0 } } });
}

function setup(role = "proofread") {
  const temp = createTempDb();
  const learner = createByokSession({ db: temp.db, now: NOW }).learner;
  // Fresh keys per test: provider pauses are keyed by credential and would
  // otherwise leak from the 429 test into the reasoning test.
  const openrouterKey = `sk-or-v1-${crypto.randomUUID()}`;
  const groqKey = `groq-${crypto.randomUUID()}`;
  saveProviderKey(learner.id, "openrouter", openrouterKey, {}, { db: temp.db, secret: MODEL_KEY_SECRET, now: NOW });
  saveProviderKey(learner.id, "groq", groqKey, {}, { db: temp.db, secret: MODEL_KEY_SECRET, now: NOW });
  const routeAccess = providerAccessForLearner(learner, { db: temp.db, secret: MODEL_KEY_SECRET });
  const route = resolveTextRoute(routeAccess, config, "fast");
  const preferences = defaultModelPreferences();
  preferences.tasks.writing = {
    primary: { provider: "openrouter", model: "openai/gpt-oss-120b" },
    fallback: { provider: "groq", model: "openai/gpt-oss-120b" },
  };
  saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
  const reservation = reserve({ learnerId: learner.id, kind: "proofread", role,
    requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
  return { temp, learner, route, reservation };
}

function modelRequestLines(calls: unknown[][]): string[] {
  return calls.map(([line]) => String(line)).filter((line) => line.startsWith("[gloss] model request"));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("model request telemetry", () => {
  it("uses the strict one-line format", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      logModelRequest({ role: "proofread", client: "desktop", sentences: 1,
        provider: "groq", model: "openai/gpt-oss-120b", fallback: 0,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0,
        status: "provider_limit", retryAfterSeconds: 20 });
      expect(info.mock.calls).toEqual([[
        "[gloss] model request role=proofread client=desktop sentences=1 " +
        "provider=groq model=openai/gpt-oss-120b fallback=0 " +
        "input_tokens=0 cached_tokens=0 output_tokens=0 status=provider_limit retry_after_s=20",
      ]]);
    } finally {
      info.mockRestore();
    }
  });

  it("allow-lists the client and parses Retry-After", () => {
    expect(modelRequestClient("desktop")).toBe("desktop");
    expect(modelRequestClient("extension")).toBe("extension");
    expect(modelRequestClient("web")).toBe("web");
    expect(modelRequestClient("Desktop")).toBe("unknown");
    expect(modelRequestClient("anything-else")).toBe("unknown");
    expect(modelRequestClient(null)).toBe("unknown");
    expect(modelRequestClient("")).toBe("unknown");
    expect(parseRetryAfterSeconds("20")).toBe(20);
    const responseAt = Date.UTC(2026, 11, 14);
    expect(parseRetryAfterSeconds(new Date(responseAt + 20_000).toUTCString(), responseAt)).toBe(20);
    expect(parseRetryAfterSeconds(null)).toBeNull();
  });

  it("keeps the speech model-check role and masks model names outside the catalog", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const marker = "private-marker";
    logModelRequest({ role: MODEL_CHECK_SPEECH_ROLE_NAME, client: "desktop", sentences: 0,
      provider: "openrouter", model: marker, fallback: 0,
      inputTokens: 0, cachedTokens: 0, outputTokens: 0, status: "ok", retryAfterSeconds: null });
    const [line] = modelRequestLines(info.mock.calls);
    expect(line).toContain("role=model_check_speech client=desktop");
    expect(line).toContain("provider=openrouter model=unlisted");
    expect(line).not.toContain(marker);
  });

  it("logs a local dispatch refusal after the AI switch changes", async () => {
    const state = setup();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn());
    try {
      setAiEnabled(false, { db: state.temp.db });
      await expect(chatWithRoute(chat, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW,
          telemetry: { client: "desktop", sentences: 1 } })).rejects.toThrow();
      const lines = modelRequestLines(info.mock.calls);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("role=proofread client=desktop sentences=1");
      expect(lines[0]).toContain("status=local_limit");
      expect(lines[0]).not.toContain("MARKER-never-log-this-text");
    } finally {
      state.temp.cleanup();
    }
  });

  it("logs a provider 429 with Retry-After, then the fallback answer", async () => {
    const state = setup();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { message: "slow down" } },
        { status: 429, headers: { "Retry-After": "20" } }))
      .mockResolvedValueOnce(plainAnswer());
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await chatWithRoute(chat, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW,
          telemetry: { client: "desktop", sentences: 1 } });
      expect(result.content).toContain("done");
      const lines = modelRequestLines(info.mock.calls);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe(
        "[gloss] model request role=proofread client=desktop sentences=1 " +
        "provider=openrouter model=openai/gpt-oss-120b fallback=0 " +
        "input_tokens=0 cached_tokens=0 output_tokens=0 status=provider_limit retry_after_s=20");
      expect(lines[1]).toBe(
        "[gloss] model request role=proofread client=desktop sentences=1 " +
        "provider=groq model=openai/gpt-oss-120b fallback=1 " +
        "input_tokens=100 cached_tokens=40 output_tokens=20 status=ok retry_after_s=-");
      const fallback = info.mock.calls.map(([line]) => String(line))
        .filter((line) => line.startsWith("[gloss] model fallback"));
      expect(fallback).toHaveLength(1);
      const month = readMonthlyRoleModelUsage(state.learner.id, MONTH, { db: state.temp.db });
      const failed = month.find((row) => row.provider === "openrouter");
      const answered = month.find((row) => row.provider === "groq");
      expect(failed).toMatchObject({ role: "proofread", requests: 1, answers: 0, measuredResponses: 0 });
      expect(answered).toMatchObject({ role: "proofread", requests: 1, answers: 1, measuredResponses: 1 });
      // The legacy daily totals still reconcile both attempts.
      expect(readDailyModelUsage(state.learner.id, { day: DAY, db: state.temp.db })
        .reduce((sum, row) => sum + row.requests, 0)).toBe(2);
      settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("counts full output with reasoning once per measured answer", async () => {
    const state = setup();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reasonedAnswer())
      .mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: "stop",
        message: { content: JSON.stringify({ text: "MARKER-never-log-this-text" }) } }] }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const firstReservation = state.reservation;
      await chatWithRoute(chat, state.route, config,
        { reservation: firstReservation, db: state.temp.db, now: NOW,
          telemetry: { client: "web", sentences: 2 } });
      settle(firstReservation.id, 0, { db: state.temp.db, now: NOW });
      const secondReservation = reserve({ learnerId: state.learner.id, kind: "proofread",
        role: "proofread", requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 },
      { db: state.temp.db, now: NOW, config });
      await chatWithRoute(chat, state.route, config,
        { reservation: secondReservation, db: state.temp.db, now: NOW,
          telemetry: { client: "web", sentences: 2 } });
      settle(secondReservation.id, 0, { db: state.temp.db, now: NOW });
      const lines = modelRequestLines(info.mock.calls);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain("input_tokens=1700 cached_tokens=100 output_tokens=300 status=ok");
      expect(lines[1]).toContain("input_tokens=0 cached_tokens=0 output_tokens=0 status=ok");
      for (const line of lines) {
        expect(line).not.toContain("MARKER-never-log-this-text");
        expect(line).toMatch(/^(\[gloss\] model request role=[a-z_]+ client=(desktop|extension|web|unknown) )/);
      }
      const month = readMonthlyRoleModelUsage(state.learner.id, MONTH, { db: state.temp.db });
      const total = month.find((row) => row.role === "proofread");
      expect(total).toMatchObject({ requests: 2, answers: 2, measuredResponses: 1,
        inputTokens: 1700, outputTokens: 300, reasoningTokens: 50 });
      expect(total?.averageTokens).toBe(2000);
      expect(readDailyModelUsage(state.learner.id, { day: DAY, db: state.temp.db })
        .reduce((sum, row) => sum + row.requests, 0)).toBe(2);
    } finally {
      state.temp.cleanup();
    }
  });
});
