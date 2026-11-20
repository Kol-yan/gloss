import { afterEach, describe, expect, it, vi } from "vitest";
import { checkLocalText } from "../desktop/src/local-checker";

describe("desktop offline checking", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns Harper suggestions while network access is unavailable", async () => {
    const localFetch = globalThis.fetch;
    const request = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (url.startsWith("data:application/wasm;") || url.startsWith("file:")) return localFetch(input, init);
      throw new Error("network must stay off");
    });
    vi.stubGlobal("fetch", request);

    const suggestions = await checkLocalText("This is an exampel sentence.");

    expect(suggestions.some((suggestion) => suggestion.source === "local" && suggestion.original === "exampel")).toBe(true);
    expect(request.mock.calls.every(([url]) => {
      const value = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      return value.startsWith("data:application/wasm;") || value.startsWith("file:");
    })).toBe(true);
  }, 30000);
});
