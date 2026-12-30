import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { installApp, requestHeaders } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
const warm = vi.hoisted(() => vi.fn(async (_id: string, _signal: AbortSignal) => true));
vi.mock("@/server/models/builtin/server", async (original) => ({
  ...await original<typeof import("@/server/models/builtin/server")>(),
  warmBuiltinModel: warm,
}));
vi.mock("@/server/models/builtin/availability", () => ({ hasBuiltinRuntime: () => true }));

import { POST } from "@/app/api/proofread/warm/route";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { setAiEnabled } from "@/server/budget";
import { getConfig } from "@/server/config";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { proxy } from "@/proxy";

const base = "http://127.0.0.1:43190";
const extension = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const modelId = "qwen3.5-4b";
installApp();

beforeEach(() => {
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
  vi.stubEnv("GLOSSY_PUBLIC_URL", base);
  warm.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

function signIn(select: boolean) {
  const { learner, sessionToken } = createEmbeddedLocalSession({ config: getConfig() });
  requestHeaders.values = new Headers({ host: new URL(base).host, "x-gloss-session": sessionToken });
  const preferences = defaultModelPreferences();
  if (select) preferences.tasks.writing = { primary: { provider: "builtin", model: modelId } };
  saveModelPreferences(learner.id, preferences);
}

function request(origin?: string) {
  return new NextRequest(`${base}/api/proofread/warm`, {
    method: "POST", headers: { host: new URL(base).host, ...(origin && { origin }) },
  });
}

describe("text-free model readiness route", () => {
  it("admits the app and extension, never a cross-site web sender", async () => {
    signIn(true);
    expect(proxy(request("https://unrelated.example"))?.status).toBe(403);
    expect((await POST(request("https://unrelated.example"))).status).toBe(403);
    expect(warm).not.toHaveBeenCalled();

    expect((await POST(request())).status).toBe(200);
    const extensionRequest = request(extension);
    expect(proxy(extensionRequest)?.status).not.toBe(403);
    warm.mockResolvedValueOnce(false);
    expect(await (await POST(extensionRequest)).json()).toEqual({ loading: true });
    expect(warm.mock.calls.map(([id]) => id)).toEqual([modelId, modelId]);
  });

  it("leaves the runtime alone without a session, a built-in choice or permission to check", async () => {
    expect((await POST(request())).status).toBe(401);
    signIn(false);
    expect(await (await POST(request())).json()).toEqual({ loading: false });
    signIn(true);
    setAiEnabled(false);
    expect(await (await POST(request())).json()).toEqual({ loading: false });
    expect(warm).not.toHaveBeenCalled();
  });
});
