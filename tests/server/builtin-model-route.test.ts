import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { dirname } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMock, installApp, login, requestHeaders } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

const machine = vi.hoisted(() => ({
  platform: "darwin", arch: "arm64", macOSVersion: "13.5", memoryBytes: 24 * 2 ** 30, freeDiskBytes: 20 * 2 ** 30,
}));
const contents = vi.hoisted(() => "A small model download fixture.");
const runtime = vi.hoisted(() => ({
  available: true,
  retry: vi.fn(async (_id: string) => {}),
  stop: vi.fn(async (_id: string) => {}),
  reconcile: vi.fn((_minutes: 5 | 15 | 60 | "never") => {}),
}));

vi.mock("@/server/models/builtin/availability", () => ({ hasBuiltinRuntime: () => runtime.available }));
vi.mock("@/server/models/builtin/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/models/builtin/server")>(),
  retryBuiltinModel: runtime.retry,
  reconcileBuiltinIdleMinutes: runtime.reconcile,
  stopBuiltinModel: runtime.stop,
}));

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
import { getDb } from "@/server/db";
import { BuiltinModelError } from "@/server/models/builtin/server";
import {
  readBuiltinIdleMinutes,
  readBuiltinMedianMs,
  writeBuiltinIdleMinutes,
  writeBuiltinMedianMs,
} from "@/server/models/builtin/preferences";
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
  runtime.available = true;
  runtime.retry.mockClear();
  runtime.reconcile.mockClear();
  runtime.stop.mockClear();
  getDb().prepare("DELETE FROM settings WHERE key = 'builtin_idle_minutes' OR key LIKE 'builtin_median_ms_%'").run();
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
  it.each(["download", "pause", "delete", "select", "retry", "set-idle"])("refuses a cross-site or extension %s before touching the store", async (action) => {
    signIn();
    const senders: Record<string, string>[] = [
      { origin: "https://other.example", "sec-fetch-site": "cross-site" },
      { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "sec-fetch-site": "cross-site" },
      { origin: "http://localhost:43181", "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" },
      { "x-forwarded-host": "other.example" },
    ];
    for (const headers of senders) {
      const body = action === "set-idle"
        ? { action, idleMinutes: 15 }
        : { action, modelId: model.id, ...(action === "delete" ? { confirm: true } : {}) };
      const attempt = request(body, headers);
      expect(proxy(attempt)?.status).toBe(403);
      expect((await POST(attempt)).status).toBe(403);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(runtime.retry).not.toHaveBeenCalled();
    expect(runtime.reconcile).not.toHaveBeenCalled();
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(await builtinModelStore().status(model)).toEqual({ state: "missing", bytes: 0 });
  });

  it("hides built-in models when the installed engine does not have the runtime", async () => {
    signIn();
    runtime.available = false;
    expect(await (await GET(request())).json()).toMatchObject({ supported: false, recommendedId: null, models: [] });
    expect((await POST(request({ action: "retry", modelId: model.id }, { origin: base }))).status).toBe(404);
    expect(runtime.retry).not.toHaveBeenCalled();
  });

  it("keeps weights in place until the owned server has exited", async () => {
    signIn();
    await download();
    const store = builtinModelStore();
    const verified = await store.verifiedPath(model);
    const { promise, resolve } = Promise.withResolvers<void>();
    runtime.stop.mockReturnValueOnce(promise);
    const deletion = POST(request({ action: "delete", modelId: model.id, confirm: true }, { origin: base }));
    try {
      await vi.waitFor(() => expect(runtime.stop).toHaveBeenCalledWith(model.id));
      expect((await stat(verified!)).isFile()).toBe(true);
      expect(await store.verifiedPath(model)).toBeNull();
    } finally {
      resolve();
      expect((await deletion).status).toBe(200);
    }
    await expect(stat(verified!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the model file when an active built-in check makes removal busy", async () => {
    signIn();
    await download();
    const verified = await builtinModelStore().verifiedPath(model);
    runtime.stop.mockRejectedValueOnce(new BuiltinModelError("busy"));

    const response = await POST(request({ action: "delete", modelId: model.id, confirm: true }, { origin: base }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "conflict" } });
    expect(await builtinModelStore().verifiedPath(model)).toBe(verified);
    expect((await stat(verified!)).isFile()).toBe(true);
  });

  it.each([5, 15, 60, "never"] as const)("stores and reconciles the built-in idle setting %s", async (idleMinutes) => {
    signIn();
    const response = await POST(request({ action: "set-idle", idleMinutes }, { origin: base }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ idleMinutes });
    expect(readBuiltinIdleMinutes(15)).toBe(idleMinutes);
    expect(runtime.reconcile).toHaveBeenCalledExactlyOnceWith(idleMinutes);
  });

  it("rejects invalid idle values and model IDs on set-idle", async () => {
    signIn();
    expect((await POST(request({ action: "set-idle", idleMinutes: 30 }, { origin: base }))).status).toBe(400);
    expect((await POST(request({ action: "set-idle", idleMinutes: 15, modelId: model.id }, { origin: base }))).status).toBe(400);
    expect(runtime.reconcile).not.toHaveBeenCalled();
  });

  it("returns only local recommendation state from a local median", async () => {
    const learner = signIn();
    await download();
    const select = await POST(request({ action: "select", modelId: model.id }, { origin: base }));
    expect(select.status).toBe(200);
    const first = await (await GET(request())).json();
    expect(first.idleMinutes).toBe(15);
    expect(first.recommendedId).toBe(model.id);
    expect(first.models[0]).not.toHaveProperty("medianMs");
    expect(first.models[0]).not.toHaveProperty("evidence");
    expect(first.models[0]).not.toHaveProperty("runs");

    writeBuiltinMedianMs(model, 10_000);
    const configKey = createHash("sha256")
      .update(JSON.stringify([cpus()[0]?.model ?? "unknown", totalmem()]))
      .digest("hex");
    const storedMedian = getDb().prepare(
      "SELECT key FROM settings WHERE key LIKE 'builtin_median_ms_%'",
    ).get();
    expect(storedMedian?.key).toBe(`builtin_median_ms_${configKey}_${model.id}_${model.sha256}`);

    const measured = await (await GET(request())).json();
    const measuredModel = measured.models.find((entry: { id: string }) => entry.id === model.id);
    expect(measuredModel).not.toHaveProperty("medianMs");
    expect(measuredModel).toMatchObject({ slowHere: true, selected: true, download: { state: "ready" } });
    expect(measured.recommendedId).toBe("gemma-4-e2b");
    expect(readModelPreferences(learner).tasks.writing.primary).toEqual({ provider: "builtin", model: model.id });
    expect(readBuiltinMedianMs({ ...model, sha256: "a".repeat(64) })).toBeUndefined();
  });

  it("returns the existing stored idle value on GET", async () => {
    signIn();
    writeBuiltinIdleMinutes("never");
    const response = await GET(request());

    expect((await response.json()).idleMinutes).toBe("never");
  });

  it("lets the embedded learner retry with a same-origin request", async () => {
    signIn();
    const response = await POST(request({ action: "retry", modelId: model.id }, { origin: base }));
    expect(response.status).toBe(200);
    expect(runtime.retry).toHaveBeenCalledExactlyOnceWith(model.id);
  });

  it("selects verified built-in weights for Writing without launching a model", async () => {
    const learnerId = signIn();
    const previous = readModelPreferences(learnerId);
    const select = () => POST(request({ action: "select", modelId: model.id }, { origin: base }));
    expect((await select()).status).toBe(409);
    expect(readModelPreferences(learnerId)).toEqual(previous);
    await download();
    expect((await select()).status).toBe(200);
    const saved = readModelPreferences(learnerId);
    expect(saved.tasks.writing).toEqual({ primary: { provider: "builtin", model: model.id } });
    expect(saved.tasks.practice).toEqual(previous.tasks.practice);
    expect(runtime.retry).not.toHaveBeenCalled();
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
