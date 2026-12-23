import { describe, expect, it, vi } from "vitest";
import { createApi, isLoopbackOrigin } from "../extension/lib/api.mjs";

const TOKEN = "test-session-token-abc";
const ENGINE_ORIGIN = "http://127.0.0.1:41234";
const HOSTED_ORIGIN = "https://gloss.li";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("engine session header", () => {
  it("counts only this computer as local", () => {
    expect(isLoopbackOrigin("http://localhost:8080")).toBe(true);
    expect(isLoopbackOrigin(HOSTED_ORIGIN)).toBe(false);
  });

  function setup(answer: Response, target: { origin?: string; sessionToken?: string }) {
    const fetch = vi.fn(async () => answer.clone());
    const api = createApi({
      fetch,
      resolveOrigin: async () => target,
      randomId: () => "11111111-1111-4111-8111-111111111111",
    });
    return { api, fetch };
  }

  const meAnswer = () => json({
    learner: { id: "learner-a", displayName: "Ana" },
    accessMode: "hosted",
    aiEnabled: true,
    quotas: { proofread: { used: 0, limit: 20 } },
  });

  it("adds X-Gloss-Session to a request to a loopback engine", async () => {
    const { api, fetch } = setup(meAnswer(), { origin: ENGINE_ORIGIN, sessionToken: TOKEN });
    await expect(api.me()).resolves.toMatchObject({ ok: true, origin: ENGINE_ORIGIN });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get("X-Gloss-Session")).toBe(TOKEN);
  });

  it("never sends the token to the hosted server", async () => {
    const { api, fetch } = setup(meAnswer(), { origin: HOSTED_ORIGIN, sessionToken: TOKEN });
    await api.me();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("never sends the token to an explicit non-loopback custom server", async () => {
    const { api, fetch } = setup(meAnswer(), { origin: "https://gloss.example", sessionToken: TOKEN });
    await api.me();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("sends no session header when the engine has no token", async () => {
    const { api, fetch } = setup(meAnswer(), { origin: ENGINE_ORIGIN });
    await api.me();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("keeps the pinned origin check before dispatch", async () => {
    const fetch = vi.fn(async () => meAnswer().clone());
    const resolveOrigin = vi.fn(async (expectedOrigin?: string) => expectedOrigin === HOSTED_ORIGIN
      ? { error: "settings" }
      : { origin: ENGINE_ORIGIN, sessionToken: TOKEN });
    const api = createApi({ fetch, resolveOrigin, randomId: () => "request-1" });
    await expect(api.me({ origin: HOSTED_ORIGIN })).resolves.toEqual({ ok: false, error: "settings" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
