import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig } from "@/server/config";
import { ModelHttpError, ModelOutputError, ModelTimeoutError } from "@/server/models/errors";
import { metaChat, type MetaChatInput } from "@/server/models/meta";
import { metaTranscribe } from "@/server/models/meta-asr";
import {
  MOCK_DEFAULT_DELAY_MS,
  MOCK_FAILURE_MARKERS,
  MOCK_MAX_DELAY_MS,
  MOCK_SITUATION,
  MOCK_TRANSCRIPT,
  mockProviderFetch,
  resolveMockDelayMs,
  resolveMockFault,
} from "@/server/models/mock-provider";
import { makeTestWav, runBudgetedModelCall } from "./helpers/budgeted-model-call";

const mocked = loadConfig({ META_API_KEY: "placeholder", GLOSSY_MODEL_MOCK: "true" });

const situationInput: MetaChatInput = {
  model: "muse-spark-1.3",
  messages: [{ role: "user", content: "The learner will answer in writing." }],
  jsonSchema: { name: "practice_situation", schema: { type: "object", properties: {} } },
  maxTokens: 2048,
};

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const chatRequest = (content: string) => ({
  method: "POST",
  body: JSON.stringify({
    model: "muse-spark-1.3",
    messages: [{ role: "user", content }],
    response_format: { type: "json_schema", json_schema: { name: "practice_situation" } },
  }),
});

describe("GLOSSY_MODEL_MOCK", () => {
  it("is off unless set to true", () => {
    expect(loadConfig({}).modelMock).toBe(false);
    expect(loadConfig({ GLOSSY_MODEL_MOCK: "" }).modelMock).toBe(false);
    expect(loadConfig({ GLOSSY_MODEL_MOCK: "false" }).modelMock).toBe(false);
    expect(mocked.modelMock).toBe(true);
    expect(() => loadConfig({ GLOSSY_MODEL_MOCK: "maybe" })).toThrow(ConfigError);
  });

  it("answers model calls without any network request", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const chat = await runBudgetedModelCall(situationInput, mocked, () => metaChat(situationInput, { config: mocked }));
    expect(JSON.parse(chat.content)).toEqual({ situation: MOCK_SITUATION });

    const input = { model: "muse-voice-transcribe-1.0", audio: makeTestWav(), purpose: "dictation" as const };
    const speech = await runBudgetedModelCall(input, mocked, () => metaTranscribe(input, { config: mocked }));
    expect(speech.text).toBe(MOCK_TRANSCRIPT);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails on request as a provider would", async () => {
    const asking = (marker: string): MetaChatInput => ({
      ...situationInput,
      messages: [{ role: "user", content: `An answer with ${marker} in it.` }],
    });
    for (const marker of [MOCK_FAILURE_MARKERS.http, MOCK_FAILURE_MARKERS.network, MOCK_FAILURE_MARKERS.output]) {
      const input = asking(marker);
      const result = runBudgetedModelCall(input, mocked, () => metaChat(input, { config: mocked }));
      if (marker === MOCK_FAILURE_MARKERS.http) await expect(result).rejects.toBeInstanceOf(ModelHttpError);
      else if (marker === MOCK_FAILURE_MARKERS.network) await expect(result).rejects.toBeInstanceOf(ModelTimeoutError);
      else await expect(result).rejects.toBeInstanceOf(ModelOutputError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("only reads documented whole-run faults and bounds their delay", () => {
    expect(resolveMockFault(undefined)).toBe("none");
    expect(resolveMockFault("")).toBe("none");
    expect(resolveMockFault("unexpected")).toBe("none");
    for (const fault of ["delay", "http", "rate_limit", "network", "output"] as const) {
      expect(resolveMockFault(` ${fault.toUpperCase()} `)).toBe(fault);
    }

    expect(resolveMockDelayMs(undefined)).toBe(0);
    expect(resolveMockDelayMs("not-a-number")).toBe(0);
    expect(resolveMockDelayMs("-5")).toBe(0);
    expect(resolveMockDelayMs("20000", "delay")).toBe(20_000);
    expect(resolveMockDelayMs(undefined, "delay")).toBe(MOCK_DEFAULT_DELAY_MS);
    expect(resolveMockDelayMs("999999", "delay")).toBe(MOCK_MAX_DELAY_MS);
  });

  it("can delay an answer by the configured 20 seconds", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("GLOSSY_MODEL_MOCK_FAULT", "delay");
    vi.stubEnv("GLOSSY_MODEL_MOCK_DELAY_MS", "20000");

    const answer = mockProviderFetch("https://mock.invalid/v1/chat/completions", chatRequest("The learner will answer."));
    let settled = false;
    void answer.then(() => { settled = true; }, () => { settled = true; });

    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const response = await answer;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      choices: [{ message: { content: JSON.stringify({ situation: MOCK_SITUATION }) } }],
    });
  });

  it("cancels a delayed answer when the request is aborted", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("GLOSSY_MODEL_MOCK_FAULT", "delay");
    vi.stubEnv("GLOSSY_MODEL_MOCK_DELAY_MS", "20000");

    const controller = new AbortController();
    const answer = mockProviderFetch("https://mock.invalid/v1/chat/completions", {
      ...chatRequest("The learner will answer."),
      signal: controller.signal,
    });
    const rejected = expect(answer).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await rejected;
  });

  it.each([
    ["http", ModelHttpError],
    ["rate_limit", ModelHttpError],
    ["network", ModelTimeoutError],
    ["output", ModelOutputError],
  ])("applies a whole-run %s fault without a learner marker", async (fault, expected) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("GLOSSY_MODEL_MOCK_FAULT", fault);
    const input: MetaChatInput = {
      ...situationInput,
      messages: [{ role: "user", content: "An ordinary request with no marker." }],
    };
    const result = runBudgetedModelCall(input, mocked, () => metaChat(input, { config: mocked }));
    await expect(result).rejects.toBeInstanceOf(expected);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves real provider calls alone when off", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"situation":"real"}' } }] }),
    );
    const config = loadConfig({ META_API_KEY: "placeholder" });
    await expect(runBudgetedModelCall(situationInput, config, () => metaChat(situationInput, { config })))
      .resolves.toMatchObject({ content: '{"situation":"real"}' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
