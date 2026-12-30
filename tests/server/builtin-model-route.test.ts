import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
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
import { PUT } from "@/app/api/desktop/model-folder/route";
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
import { defaultModelDirectory } from "@/server/models/builtin/folder";
import { builtinModelFolders, builtinModelStore } from "@/server/models/builtin/store";
import { BUILTIN_MODELS } from "@/server/models/builtin/catalog";
import { removeProviderKey, saveProviderKey } from "@/server/models/key-store";
import type { BuiltinModelsView } from "@/shared/contracts";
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
    expect(dirname(installed!)).toBe(defaultModelDirectory(databasePath));
    expect(dirname(dirname(installed!))).toBe(dirname(databasePath));
    const copy = backUpDatabase(databasePath, "0.0.0", "1_fixture");
    expect((await stat(copy)).isFile()).toBe(true);
    expect(await readdir(defaultModelDirectory(databasePath))).toHaveLength(1);

    const preferences = defaultModelPreferences();
    preferences.tasks.writing = { primary: { provider: "builtin", model: model.id } };
    saveModelPreferences(learnerId, preferences);
    const command = { action: "delete", modelId: model.id };
    const warning = await POST(request(command));
    expect(warning.status).toBe(409);
    expect(await warning.json()).toMatchObject({
      confirmationRequired: true, message: "Writing will have no AI model. Spelling and basic grammar checks still work.",
    });
    expect(await builtinModelStore().verifiedPath(model)).toBe(installed);
    const removed = await POST(request({ ...command, confirm: true }));
    expect(await removed.json()).toEqual({ download: { state: "missing", bytes: 0 } });
    expect(await readdir(defaultModelDirectory(databasePath))).toEqual([]);
    expect(readModelPreferences(learnerId)).toEqual(defaultModelPreferences());
  });

  describe("the choice for Writing", () => {
    const mac = { provider: "builtin", model: model.id };
    const cloud = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    const view = async () => (await (await GET(request())).json()) as BuiltinModelsView;
    const writing = (learnerId: string) => readModelPreferences(learnerId).tasks.writing;
    const chosen = async () => (await view()).models.find((entry) => entry.selected)?.id;

    // The embedded learner is one and the same in every test.
    beforeEach(() => {
      vi.stubEnv("GLOSSY_KEY_SECRET", "fixture-only-key-material-0123456789");
      const learnerId = signIn();
      removeProviderKey(learnerId, "openrouter");
      saveModelPreferences(learnerId, defaultModelPreferences());
    });

    it("takes a downloaded model by itself for a person without any other", async () => {
      const learnerId = signIn();
      expect((await view()).models.some((entry) => entry.selected)).toBe(false);
      await download();
      // The engine does it, so the window may be closed by then.
      await vi.waitFor(() => expect(writing(learnerId).primary).toEqual(mac));
      expect(await chosen()).toBe(model.id);
    });

    it("reads a model found in the folder once, then takes it", async () => {
      const learnerId = signIn();
      const directory = defaultModelDirectory(getConfig().databasePath);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `${model.id}-${model.sha256}-${model.fileName}`), contents);
      const [first] = await Promise.all([view(), view()]);
      expect(first.models[0].download.state).toBe("checking");
      await vi.waitFor(async () => expect(await chosen()).toBe(model.id));
      expect(writing(learnerId).primary).toEqual(mac);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps the recommendation on a full disk", async () => {
      signIn();
      const before = (await view()).recommendedId;
      const free = machine.freeDiskBytes;
      machine.freeDiskBytes = 0;
      try {
        const full = await view();
        expect(full.recommendedId).toBe(before);
        expect(full.models.every((entry) => !entry.canDownload)).toBe(true);
      } finally { machine.freeDiskBytes = free; }
    });

    it("leaves the choice alone when there is another text model", async () => {
      const learnerId = signIn();
      saveProviderKey(learnerId, "openrouter", "example-openrouter-value");
      const before = writing(learnerId);
      await download();
      expect(await chosen()).toBeUndefined();
      expect(writing(learnerId)).toEqual(before);
    });

    it("keeps the fallback of a connected provider and drops one without a key", async () => {
      const learnerId = signIn();
      const preferences = defaultModelPreferences();
      preferences.tasks.writing = { primary: { provider: "openrouter", model: "meta/muse-ember-1.1" }, fallback: cloud };
      saveProviderKey(learnerId, "openrouter", "example-openrouter-value");
      saveModelPreferences(learnerId, preferences);
      await download();
      expect((await POST(request({ action: "select", modelId: model.id }))).status).toBe(200);
      expect(writing(learnerId)).toEqual({ primary: mac, fallback: cloud });
      removeProviderKey(learnerId, "openrouter");
      expect((await POST(request({ action: "select", modelId: model.id }))).status).toBe(200);
      expect(writing(learnerId)).toEqual({ primary: mac });
    });

    it("names what Writing uses after the chosen model is deleted, and then uses it", async () => {
      const learnerId = signIn();
      saveProviderKey(learnerId, "openrouter", "example-openrouter-value");
      await download();
      const preferences = defaultModelPreferences();
      preferences.tasks.writing = { primary: mac as never, fallback: cloud as never };
      saveModelPreferences(learnerId, preferences);
      const about = (await view()).models.find((entry) => entry.selected)!.afterDelete;
      expect(about).toBe("Writing will use GPT-OSS 120B from OpenRouter instead.");
      expect(await (await POST(request({ action: "delete", modelId: model.id }))).json()).toMatchObject({ message: about });
      expect(writing(learnerId).primary).toEqual(mac);
      expect((await POST(request({ action: "delete", modelId: model.id, confirm: true }))).status).toBe(200);
      expect(writing(learnerId)).toEqual({ primary: cloud });
    });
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

  describe("the folder of the models", () => {
    const launch = "fixture-launch-".repeat(3);
    let folder = "";
    beforeEach(async () => {
      vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_SECRET", launch);
      folder = await realpath(await mkdtemp(join(tmpdir(), "gloss-chosen-")));
    });
    afterEach(async () => {
      await builtinModelFolders().settled();
      getDb().prepare("DELETE FROM settings WHERE key LIKE 'builtin_model_folder%'").run();
      await rm(folder, { recursive: true, force: true });
    });

    function choose(headers: Record<string, string> = {}, path = folder) {
      return new NextRequest(`${base}/api/desktop/model-folder`, {
        method: "PUT",
        headers: { host: new URL(base).host, "x-gloss-local-secret": launch, ...headers },
        body: JSON.stringify({ path }),
      });
    }

    it("takes a path only from the Mac app's own panel", async () => {
      expect((await PUT(choose())).status).toBe(401);
      login();
      expect((await PUT(choose())).status).toBe(401);
      signIn();
      const senders: Record<string, string>[] = [
        { "x-gloss-local-secret": "" }, { "x-gloss-local-secret": "another-launch-value" },
        // A page or an extension that somehow knew the secret still names itself.
        { origin: base, "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "same-origin" },
        { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" }, { origin: "https://other.example" },
      ];
      for (const headers of senders) expect((await PUT(choose(headers))).status).toBe(403);
      expect((await POST(request({ action: "move-models", changeId: crypto.randomUUID(), path: folder }, { origin: base }))).status).toBe(400);
      expect((await PUT(choose({}, "relative/folder"))).status).toBe(409);
      expect(builtinModelFolders().current().isDefault).toBe(true);
      expect((await PUT(choose())).status).toBe(200);
      expect(builtinModelFolders().current().path).toBe(folder);
    });

    it("reports the folder, asks before a move and shows the move to its end", async () => {
      signIn();
      await download();
      const before = (await (await GET(request())).json()).storage;
      expect(before).toMatchObject({
        folder: { isDefault: true, state: "ready", name: "models" }, change: null,
        usedBytes: model.bytes, downloaded: [{ id: model.id, name: model.name, task: "writing", bytes: model.bytes }],
      });
      expect(before.folder.freeBytes).toBeGreaterThan(0);
      expect(before.folder.volumeName).not.toBe("");

      const { storage } = await (await PUT(choose())).json();
      expect(storage).toMatchObject({
        folder: { isDefault: true }, change: { state: "proposed", path: folder, models: 1, totalBytes: model.bytes, bytes: 0 },
      });
      expect((await POST(request({ action: "move-models", changeId: crypto.randomUUID() }, { origin: base }))).status).toBe(409);
      const move = await POST(request({ action: "move-models", changeId: storage.change.id }, { origin: base }));
      expect(move.status).toBe(202);
      await builtinModelFolders().settled();
      const after = (await (await GET(request())).json()).storage;
      expect(after).toMatchObject({ folder: { path: folder, isDefault: false, state: "ready" }, change: null, usedBytes: model.bytes });

      const back = (await (await POST(request({ action: "use-default-folder" }, { origin: base }))).json()).storage;
      expect(back.change).toMatchObject({ state: "proposed", name: "models" });
      const cancelled = await POST(request({ action: "cancel-move", changeId: back.change.id }, { origin: base }));
      expect((await cancelled.json()).storage).toMatchObject({ change: null, folder: { path: folder } });
    });

    it("refuses every model action while the folder is gone and does not make it again", async () => {
      signIn();
      const chosen = join(folder, "models of mine");
      await mkdir(chosen);
      expect((await PUT(choose({}, chosen))).status).toBe(200);
      await rm(chosen, { recursive: true });
      const view = await (await GET(request())).json();
      expect(view.storage).toMatchObject({
        folder: { state: "missing", freeBytes: null, message: expect.stringContaining("models of mine") }, usedBytes: 0,
      });
      expect(view.models[0]).toMatchObject({ download: { state: "unavailable" } });
      for (const action of ["download", "select", "delete", "retry", "pause"]) {
        const refused = await POST(request({ action, modelId: model.id }, { origin: base }));
        expect(refused.status).toBe(409);
        expect((await refused.json()).error.message).toBe(view.storage.folder.message);
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await readdir(folder)).toEqual([]);
      await mkdir(chosen);
      await writeFile(join(chosen, `${model.id}-${model.sha256}-${model.fileName}`), contents);
      expect((await (await GET(request())).json()).storage.downloaded).toHaveLength(1);
    });
  });
});
