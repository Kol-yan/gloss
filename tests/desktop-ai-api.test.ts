import { describe, expect, it, vi } from "vitest";
import { invoke } from "../desktop/src/bridge";
import { aiApi } from "../desktop/src/ai-api";

vi.mock("../desktop/src/bridge", () => ({ invoke: vi.fn() }));

function nativeSettingsPathAllowed(path: string) {
  return (path === "/api/ai-settings" || path.startsWith("/api/ai-settings/"))
    && !path.includes("//")
    && !path.includes("..")
    && path.length <= 128
    && /^[a-z0-9/_-]+$/.test(path);
}

describe("AI settings API", () => {
  it("loads every page of a provider catalog", async () => {
    const invokeMock = vi.mocked(invoke);
    const catalog = Array.from({ length: 350 }, (_, index) => ({
      provider: "openrouter",
      providerName: "OpenRouter",
      model: `vendor/model-${index}`,
      name: `Model ${index}`,
      recommended: false,
      phrase: "",
      tooltip: "",
      preview: false,
      mode: null,
      checked: false,
    }));
    invokeMock.mockImplementation(async (_command, args) => {
      const path = String(args?.path);
      expect(nativeSettingsPathAllowed(path)).toBe(true);
      const segments = path.split("/");
      const offset = Number(segments[6]);
      const models = catalog.slice(offset, offset + 100);
      const nextOffset = offset + models.length < catalog.length ? offset + models.length : null;
      const response = JSON.stringify({ status: "loaded", models, nextOffset });
      expect(new TextEncoder().encode(response).byteLength).toBeLessThan(256 * 1024);
      return response as never;
    });

    const result = await aiApi.loadProviderModels("openrouter", "writing");

    expect(result.status).toBe("loaded");
    expect(result.models).toHaveLength(350);
    expect(result.models.at(-1)?.model).toBe("vendor/model-349");
    expect(invokeMock.mock.calls.map(([, args]) => args?.path)).toEqual([
      "/api/ai-settings/models/openrouter/writing/0",
      "/api/ai-settings/models/openrouter/writing/100",
      "/api/ai-settings/models/openrouter/writing/200",
      "/api/ai-settings/models/openrouter/writing/300",
    ]);
  });
});
