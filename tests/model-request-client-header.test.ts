import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../extension/lib/api.mjs";
import { dictate, detect, learnExpressions, proofread, transcribe } from "@/features/api/client";
import { setCurrentSession } from "@/features/api/access-store";
import type { MeResponse } from "@/shared/contracts";

// Every model-backed request from the web and the extension names its client,
// so the server can attribute spend. The header is a label, not a permission.

const ME: MeResponse = {
  learner: { id: "l1", displayName: "Alex" },
  accessMode: "hosted",
  keySource: "hosted",
  aiEnabled: true,
  quotas: { proofread: { used: 1, limit: 20 }, detect: { used: 0, limit: 20 }, evaluate: { used: 0, limit: 30 }, asrSeconds: { used: 0, limit: 600 } },
};
const HASH = "a".repeat(64);
const failure = () => new Response(JSON.stringify({ error: { code: "internal", message: "Not used." } }), { status: 500 });

describe("web client labels its model requests", () => {
  beforeEach(() => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    }));
    setCurrentSession(ME);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sends X-Gloss-Client: web on proofread, detect, learning and both speech routes", async () => {
    const fetch = vi.fn().mockResolvedValue(failure());
    vi.stubGlobal("fetch", fetch);

    await proofread("A sentence to check.");
    await detect([{ hash: HASH, text: "A sentence." }]);
    await learnExpressions("A sentence to check.");
    await transcribe("attempt-1", new Blob(["wav"]));
    await dictate(new Blob(["wav"]));

    expect(fetch).toHaveBeenCalledTimes(5);
    for (const [, init] of fetch.mock.calls) {
      expect((init as RequestInit).headers).toBeInstanceOf(Headers);
      expect(((init as RequestInit).headers as Headers).get("X-Gloss-Client")).toBe("web");
    }
  });
});

describe("extension client labels its model requests", () => {
  function setup(answer: Response) {
    const fetch = vi.fn(async () => answer.clone());
    const api = createApi({
      fetch,
      resolveOrigin: async () => ({ origin: "http://localhost:3000" }),
      randomId: () => "11111111-1111-4111-8111-111111111111",
    });
    return { api, fetch };
  }

  it("sends X-Gloss-Client: extension on proofread, detect and learning", async () => {
    const { api, fetch } = setup(failure());

    await api.check("A sentence to check.");
    await api.detect([{ hash: HASH, text: "A sentence." }]);
    await api.learning("A sentence to check.");

    expect(fetch).toHaveBeenCalledTimes(3);
    const calls = fetch.mock.calls as unknown as [string, { headers: Record<string, string> }][];
    for (const [, init] of calls) {
      expect(init.headers["X-Gloss-Client"]).toBe("extension");
    }
  });
});
