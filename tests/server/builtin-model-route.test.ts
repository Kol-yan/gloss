import { readdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMock, installApp, login, requestHeaders } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

const machine = vi.hoisted(() => ({
  platform: "darwin", arch: "arm64", macOSVersion: "13.5", memoryBytes: 24 * 2 ** 30, freeDiskBytes: 20 * 2 ** 30,
}));
const contents = vi.hoisted(() => "A small model download fixture.");

vi.mock("@/server/models/builtin/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/models/builtin/store")>(),
  builtinModelMachine: async () => machine,
}));
vi.mock("@/server/models/builtin/catalog", async (importOriginal) => {
  const catalog = await importOriginal<typeof import("@/server/models/builtin/catalog")>();
  const { createHash } = await import("node:crypto");
  return {
    ...catalog,
    BUILTIN_MODELS: catalog.BUILTIN_MODELS.map((model) => ({
      ...model,
      url: "https://models.example/fixture.gguf",
      bytes: Buffer.byteLength(contents),
      sha256: createHash("sha256").update(contents).digest("hex"),
    })),
  };
});

import { GET, POST } from "@/app/api/desktop/builtin-models/route";
import { proxy } from "@/proxy";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { getConfig } from "@/server/config";
import { backUpDatabase } from "@/server/db/backup";
import { builtinModelDirectory, builtinModelStore } from "@/server/models/builtin/store";
import { BUILTIN_MODELS } from "@/server/models/builtin/catalog";
import { defaultModelPreferences, readModelPreferences, saveModelPreferences } from "@/server/models/settings";

const base = "http://127.0.0.1:43180";
const url = `${base}/api/desktop/builtin-models`;
const model = BUILTIN_MODELS[0];

installApp();

beforeEach(async () => {
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
  vi.stubEnv("GLOSSY_PUBLIC_URL", base);
  machine.arch = "arm64";
  await builtinModelStore().remove(model);
});
afterEach(() => vi.unstubAllEnvs());

function signIn() {
  const redemption = createEmbeddedLocalSession({ config: getConfig() });
  requestHeaders.values = new Headers({
    host: new URL(base).host,
    "x-gloss-session": redemption.sessionToken,
  });
  return redemption.learner.id;
}

function request(body?: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { host: new URL(base).host, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function download() {
  fetchMock.mockImplementation(async () => new Response(contents));
  const response = await POST(request({ action: "download", modelId: model.id }, {
    origin: base, "sec-fetch-site": "same-origin",
  }));
  expect(response.status).toBe(202);
  await vi.waitFor(async () => expect((await builtinModelStore().status(model)).state).toBe("ready"));
}

describe("embedded model download route", () => {
  it.each(["download", "pause", "delete"])("refuses a cross-site or extension %s before touching the store", async (action) => {
    signIn();
    const senders: Record<string, string>[] = [
      { origin: "https://other.example", "sec-fetch-site": "cross-site" },
      { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "sec-fetch-site": "cross-site" },
      { origin: "http://localhost:43181", "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" },
      { "x-forwarded-host": "other.example" },
    ];
    for (const headers of senders) {
      const attempt = request({ action, modelId: model.id, ...(action === "delete" ? { confirm: true } : {}) }, headers);
      expect(proxy(attempt)?.status).toBe(403);
      expect((await POST(attempt)).status).toBe(403);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await builtinModelStore().status(model)).toEqual({ state: "missing", bytes: 0 });
  });

  it("requires the embedded learner and ignores client-provided artifact data", async () => {
    const command = { action: "download", modelId: model.id };
    expect((await POST(request(command))).status).toBe(401);
    login();
    expect((await POST(request(command))).status).toBe(401);
    signIn();
    expect((await POST(request({ ...command, url: "https://other.example/file" }))).status).toBe(400);
    expect((await POST(request({ ...command, modelId: "../../other" }))).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("downloads only on request, respects the selected model, and keeps files beside the database", async () => {
    const learnerId = signIn();
    const before = await GET(request());
    expect(before.headers.get("cache-control")).toBe("no-store");
    expect((await before.json()).models.map((entry: { id: string }) => entry.id)).toEqual(BUILTIN_MODELS.map(({ id }) => id));
    expect(fetchMock).not.toHaveBeenCalled();
    await download();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(model.url, expect.objectContaining({ cache: "no-store" }));
    const databasePath = getConfig().databasePath;
    const installed = await builtinModelStore().verifiedPath(model);
    expect(dirname(installed!)).toBe(builtinModelDirectory(databasePath));
    expect(dirname(dirname(installed!))).toBe(dirname(databasePath));
    const copy = backUpDatabase(databasePath, "0.0.0", "1_fixture");
    expect((await stat(copy)).isFile()).toBe(true);
    expect(await readdir(builtinModelDirectory(databasePath))).toHaveLength(1);

    const preferences = defaultModelPreferences();
    preferences.tasks.writing.primary = { provider: "builtin", model: model.id };
    saveModelPreferences(learnerId, preferences);
    const command = { action: "delete", modelId: model.id };
    const warning = await POST(request(command));
    expect(warning.status).toBe(409);
    expect(await warning.json()).toMatchObject({ confirmationRequired: true });
    expect(await builtinModelStore().verifiedPath(model)).toBe(installed);
    const removed = await POST(request({ ...command, confirm: true }));
    expect(await removed.json()).toEqual({ download: { state: "missing", bytes: 0 } });
    expect(await readdir(builtinModelDirectory(databasePath))).toEqual([]);
    expect(readModelPreferences(learnerId)).toEqual(preferences);
  });

  it("hides built-in models on unsupported Macs and the public server", async () => {
    signIn();
    machine.arch = "x64";
    expect(await (await GET(request())).json()).toMatchObject({ supported: false, models: [] });
    expect((await POST(request({ action: "download", modelId: model.id }))).status).toBe(404);
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "false");
    expect((await GET(request())).status).toBe(404);
    expect((await POST(request({ action: "download", modelId: model.id }))).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
