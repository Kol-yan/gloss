import { mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchMock, installApp } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

const launched = vi.hoisted(() => [] as { weights: string; dataDirectory: string; stopped: boolean }[]);
vi.mock("@/server/models/builtin/availability", () => ({
  builtinExecutable: () => "/fixture/server", hasBuiltinRuntime: () => true,
}));
vi.mock("@/server/models/builtin/process", () => ({
  BUILTIN_PARALLEL_REQUESTS: 2,
  launchBuiltinProcess: (_executable: string, weights: string, _id: string, dataDirectory: string) => {
    const entry = { weights, dataDirectory, stopped: false };
    launched.push(entry);
    const lifetime = new AbortController();
    const exit = Promise.withResolvers<void>();
    return {
      connection: Promise.resolve({ baseUrl: "http://127.0.0.1:44992/v1", apiKey: "fixture", signal: lifetime.signal }),
      exited: exit.promise,
      stop: () => { entry.stopped = true; lifetime.abort(); exit.resolve(); return exit.promise; },
    };
  },
}));
vi.mock("@/server/models/builtin/catalog", async (importOriginal) => {
  const catalog = await importOriginal<typeof import("@/server/models/builtin/catalog")>();
  const { createHash } = await import("node:crypto");
  return {
    ...catalog,
    recommendBuiltinModels: () => ({ supported: true, recommendedId: null, models: [], idleMinutes: 15 }),
    BUILTIN_MODELS: catalog.BUILTIN_MODELS.map((model) => ({
      ...model, bytes: 7, sha256: createHash("sha256").update("weights").digest("hex"),
    })),
  };
});

import { getConfig } from "@/server/config";
import { BUILTIN_MODELS } from "@/server/models/builtin/catalog";
import { withBuiltinModel } from "@/server/models/builtin/server";
import { builtinModelFolders } from "@/server/models/builtin/store";

installApp();
const model = BUILTIN_MODELS[0];
let root = "";

beforeEach(async () => {
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
  vi.stubEnv("GLOSSY_PUBLIC_URL", "http://127.0.0.1:43180");
  fetchMock.mockImplementation(async () => new Response("ok"));
  root = await realpath(await mkdtemp(join(tmpdir(), "gloss-away-")));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("stops a model whose folder goes away and answers again when it is back, in the same run", async () => {
  await writeFile(join(root, `${model.id}-${model.sha256}-${model.fileName}`), "weights");
  await builtinModelFolders().propose(root);
  const ask = () => withBuiltinModel(model.id, async () => "answer");
  expect(await ask()).toBe("answer");
  expect(dirname(launched[0].weights)).toBe(root);
  // The working files of the server stay with gloss, not beside the weights.
  expect(launched[0].dataDirectory).toBe(dirname(getConfig().databasePath));

  await rename(root, `${root}-away`);
  await expect(ask()).rejects.toMatchObject({ reason: "unavailable" });
  await vi.waitFor(() => expect(launched[0].stopped).toBe(true));
  await expect(ask()).rejects.toMatchObject({ reason: "unavailable" });
  expect(launched).toHaveLength(1);

  await rename(`${root}-away`, root);
  expect(await ask()).toBe("answer");
  expect(launched).toHaveLength(2);

  // The folder goes away while a check is running.
  await expect(withBuiltinModel(model.id, async () => {
    await rename(root, `${root}-away`);
    throw new Error("connection lost");
  })).rejects.toMatchObject({ reason: "unavailable" });
  await rename(`${root}-away`, root);
  expect(await ask()).toBe("answer");
});
