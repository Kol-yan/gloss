import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installApp } from "./helpers/app";

const send = vi.hoisted(() => vi.fn<typeof import("@/server/models/dispatch").chatWithRoute>());
vi.mock("@/server/models/dispatch", () => ({ chatWithRoute: send }));
vi.mock("@/server/models/builtin/availability", () => ({ hasBuiltinRuntime: () => true }));

import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db";
import { measureBuiltinLatency } from "@/server/models/builtin/benchmark";
import { BUILTIN_MODELS } from "@/server/models/builtin/catalog";
import { readBuiltinMedianMs } from "@/server/models/builtin/preferences";
import { readModelPreferences, saveModelPreferences } from "@/server/models/settings";

const [qwen, gemma] = BUILTIN_MODELS;
installApp();

beforeEach(() => {
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
  vi.stubEnv("GLOSSY_PUBLIC_URL", "http://127.0.0.1:43190");
  send.mockReset();
  getDb().prepare("DELETE FROM settings WHERE key LIKE 'builtin_median_ms_%'").run();
  const { learner } = createEmbeddedLocalSession({ config: getConfig() });
  const preferences = readModelPreferences(learner.id);
  preferences.tasks.writing = { primary: { provider: "builtin", model: qwen.id } };
  saveModelPreferences(learner.id, preferences);
});
afterEach(() => vi.unstubAllEnvs());

function response(latencyMs: number) {
  return {
    content: "The model response.", usage: null, latencyMs, answeredBy: { provider: "builtin", model: qwen.id },
  };
}

describe("first-load writing latency measurement", () => {
  it("stores the middle of five synthetic checks and does not repeat a saved measurement", async () => {
    for (const ms of [1_100, 2_200, 1_575, 6_000, 400]) send.mockResolvedValueOnce(response(ms));
    await measureBuiltinLatency(qwen, new AbortController().signal);
    expect(readBuiltinMedianMs(qwen)).toBe(1_575);
    expect(readBuiltinMedianMs(gemma)).toBeUndefined();
    expect(new Set(send.mock.calls.map(([request]) => request.messages[1].content)).size).toBe(5);
    expect(send.mock.calls.every(([, route, , { reservation }]) =>
      route.provider === "builtin" && route.model === qwen.id && reservation.maxCostMicros === 0)).toBe(true);
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM check_runs").get()?.count).toBe(0);

    await measureBuiltinLatency(qwen, new AbortController().signal);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("does not report a median after a failure with only part of the sample", async () => {
    send.mockResolvedValueOnce(response(500)).mockRejectedValueOnce(new Error("Probe interrupted"));
    await expect(measureBuiltinLatency(qwen, new AbortController().signal)).rejects.toThrow("Probe interrupted");
    expect(readBuiltinMedianMs(qwen)).toBeUndefined();
  });
});
