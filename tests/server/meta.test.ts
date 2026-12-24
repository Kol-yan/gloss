import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/server/config";
import {
  ModelHttpError,
  ModelNotConfiguredError,
  ModelOutputError,
  ModelTimeoutError,
  UnknownModelError,
} from "@/server/models/errors";
import { metaChat, type MetaChatInput } from "@/server/models/meta";
import { runBudgetedModelCall } from "./helpers/budgeted-model-call";

const config = loadConfig({
  META_API_KEY: "secret-key",
  META_API_BASE_URL: "https://meta.test/v1/",
});

const input: MetaChatInput = {
  model: "muse-spark-1.3",
  messages: [{ role: "user", content: "hi" }],
  jsonSchema: { name: "thing", schema: { type: "object", properties: {} } },
  maxTokens: 2048,
  temperature: 0,
};

const budgeted = (request: MetaChatInput, cfg = config) =>
  runBudgetedModelCall(request, cfg, () => metaChat(request, { config: cfg }));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const reply = (message: unknown, extra: Record<string, unknown> = {}, status = 200) =>
  new Response(JSON.stringify({ choices: [message], ...extra }), { status });
const ok = (content: unknown, extra: Record<string, unknown> = {}) =>
  reply({ message: { content }, finish_reason: "stop" }, extra);

describe("metaChat request", () => {
  it("posts an OpenAI-style strict json_schema request with bearer auth", async () => {
    fetchMock.mockResolvedValueOnce(ok('{"a":1}', { usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    const result = await budgeted(input);

    expect(result).toMatchObject({ content: '{"a":1}', usage: { inputTokens: 10, outputTokens: 5 } });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://meta.test/v1/chat/completions");
    expect(init.method).toBe("POST");
    const outboundHeaders = new Headers(init.headers);
    expect(outboundHeaders.get("authorization")).toBe("Bearer secret-key");
    expect(outboundHeaders.get("content-type")).toBe("application/json");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toEqual({
      model: "muse-spark-1.3",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 2048,
      temperature: 0,
      reasoning_effort: "minimal",
      response_format: {
        type: "json_schema",
        json_schema: { name: "thing", strict: true, schema: input.jsonSchema.schema },
      },
    });
  });

  it("omits temperature when not given", async () => {
    fetchMock.mockResolvedValueOnce(ok("{}"));
    await budgeted({ ...input, temperature: undefined });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("temperature");
  });

  it("sends reasoning effort at the top level without reducing the output budget", async () => {
    fetchMock.mockResolvedValueOnce(ok("{}", { usage: { prompt_tokens: 10, completion_tokens: 1100,
      completion_tokens_details: { reasoning_tokens: 900 } } }));
    const request = { ...input, maxTokens: 4096, reasoningEffort: "minimal" as const };
    const result = await budgeted(request);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      max_tokens: 4096, reasoning_effort: "minimal",
    });
    expect(result.usage).toMatchObject({ outputTokens: 200, reasoningTokens: 900, totalOutputTokens: 1100 });
  });

  it("limits hidden reasoning when the role names no effort or a higher one", async () => {
    for (const reasoningEffort of [undefined, "medium"] as const) {
      fetchMock.mockResolvedValueOnce(ok("{}"));
      await budgeted({ ...input, maxTokens: 4096, reasoningEffort });
      expect(JSON.parse(fetchMock.mock.lastCall![1].body).reasoning_effort).toBe("low");
    }
  });

  it("refuses to call without a key, with an unpriced model or with a small max_tokens", async () => {
    await expect(metaChat(input, { config: loadConfig({}) })).rejects.toThrow(ModelNotConfiguredError);
    await expect(metaChat({ ...input, model: "mystery-1" }, { config })).rejects.toThrow(UnknownModelError);
    await expect(metaChat({ ...input, maxTokens: 1024 }, { config })).rejects.toThrow(RangeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a valid adapter call when no reserved budget context is installed", async () => {
    await expect(metaChat(input, { config })).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("metaChat usage", () => {
  it("accepts input/output token names", async () => {
    fetchMock.mockResolvedValueOnce(ok("{}", { usage: { input_tokens: 7, output_tokens: 3 } }));
    expect((await budgeted(input)).usage).toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
      freshInputTokens: 7,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalOutputTokens: 3,
      totalTokens: 10,
    });
  });

  it("splits cached input and reasoning from ordinary tokens without counting either twice", async () => {
    // Field meanings checked against https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create on 2026-11-17.
    fetchMock.mockResolvedValueOnce(ok("{}", { usage: {
      prompt_tokens: 1000,
      completion_tokens: 75,
      prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 },
      completion_tokens_details: { reasoning_tokens: 25 },
    } }));
    const usage = (await budgeted(input)).usage;
    expect(usage).toMatchObject({
      inputTokens: 1000,
      freshInputTokens: 300,
      cacheReadTokens: 600,
      cacheWriteTokens: 100,
      outputTokens: 50,
      reasoningTokens: 25,
      totalOutputTokens: 75,
      totalTokens: 1075,
    });
  });

  it("reports null for missing or malformed usage", async () => {
    for (const usage of [undefined, {}, { prompt_tokens: 5 }, { prompt_tokens: "5", completion_tokens: 1 }, { prompt_tokens: -1, completion_tokens: 1 }]) {
      fetchMock.mockResolvedValueOnce(ok("{}", usage === undefined ? {} : { usage }));
      expect((await budgeted(input)).usage).toBeNull();
    }
  });

  it("joins text parts when content is a list", async () => {
    fetchMock.mockResolvedValueOnce(ok([{ type: "text", text: '{"a"' }, { type: "text", text: ":1}" }]));
    expect((await budgeted(input)).content).toBe('{"a":1}');
  });
});

describe("metaChat errors", () => {
  it("reports non-2xx answers as ModelHttpError without the body", async () => {
    for (const status of [400, 401, 429, 500, 503]) {
      fetchMock.mockResolvedValueOnce(new Response("secret provider detail", { status }));
      const error = await budgeted(input).catch((e) => e);
      expect(error).toBeInstanceOf(ModelHttpError);
      expect(error.status).toBe(status);
      expect(error.message).not.toContain("secret");
    }
  });

  it("reports unusable answers as ModelOutputError and keeps usage for settling", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>gateway</html>", { status: 200 }));
    await expect(budgeted(input)).rejects.toMatchObject({
      name: "ModelOutputError",
      reason: "envelope_not_json",
      usage: null,
    });

    fetchMock.mockResolvedValueOnce(
      reply({ message: { content: '{"edits":[' }, finish_reason: "length" }, {
        usage: { prompt_tokens: 100, completion_tokens: 2048 },
      }),
    );
    await expect(budgeted(input)).rejects.toMatchObject({
      reason: "truncated",
      usage: { inputTokens: 100, outputTokens: 2048 },
    });

    fetchMock.mockResolvedValueOnce(ok("   ", { usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    await expect(budgeted(input)).rejects.toBeInstanceOf(ModelOutputError);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [] }), { status: 200 }));
    await expect(budgeted(input)).rejects.toBeInstanceOf(ModelOutputError);
  });

  it("treats a dropped connection as outcome unknown", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(budgeted(input)).rejects.toMatchObject({
      name: "ModelTimeoutError",
      reason: "network",
    });
  });

  it("times out via AbortSignal", async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const error = await runBudgetedModelCall(input, config, () => metaChat(input, { config, timeoutMs: 20 })).catch((e) => e);
    expect(error).toBeInstanceOf(ModelTimeoutError);
    expect(error.reason).toBe("timeout");
  });

  it("reports a caller abort as outcome unknown", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          controller.abort();
        }),
    );
    const request = { ...input, signal: controller.signal };
    const error = await runBudgetedModelCall(request, config, () => metaChat(request, { config })).catch((e) => e);
    expect(error).toBeInstanceOf(ModelTimeoutError);
    expect(error.reason).toBe("aborted");
  });
});
