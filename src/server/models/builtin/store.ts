import { execFile } from "node:child_process";
import { arch, platform, totalmem } from "node:os";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { getConfig } from "@/server/config";
import type { ModelStorage } from "@/shared/contracts";
import { BUILTIN_MODELS } from "./catalog";
import type { ModelDownloadService } from "./download";
import { modelFolderStateMessage, volumeNameOf } from "./folder";
import { ModelFolders } from "./move";

const RELEASE_RETRY_MS = 500;
const exec = promisify(execFile);
const engine = globalThis as typeof globalThis & { glossModelFolders?: Map<string, ModelFolders> };

export function builtinModelFolders(databasePath = getConfig().databasePath): ModelFolders {
  // Route bundles and the runtime share the same writer in the embedded engine.
  const all = engine.glossModelFolders ??= new Map();
  let folders = all.get(databasePath);
  if (!folders) {
    folders = new ModelFolders({ databasePath, models: BUILTIN_MODELS, releaseModel, onInstalled });
    all.set(databasePath, folders);
  }
  return folders;
}

export function builtinModelStore(databasePath = getConfig().databasePath): ModelDownloadService {
  return builtinModelFolders(databasePath).store();
}

// The download goes on after its window is closed, so the engine itself puts
// the model to work.
function onInstalled({ id }: { id: string }): void {
  void import("./choice").then(({ selectBuiltinModelIfAlone }) => selectBuiltinModelIfAlone(id))
    .catch(() => console.warn("[gloss] a downloaded model was not chosen"));
}

// A model that is answering keeps its old file until it is done.
async function releaseModel(id: string): Promise<void> {
  const { BuiltinModelError, stopBuiltinModel } = await import("./server");
  while (true) {
    try {
      return await stopBuiltinModel(id);
    } catch (error) {
      if (!(error instanceof BuiltinModelError) || error.reason !== "busy") throw error;
      await sleep(RELEASE_RETRY_MS, undefined, { ref: false });
    }
  }
}

export async function builtinModelStorage(databasePath: string): Promise<ModelStorage> {
  const folders = builtinModelFolders(databasePath);
  const folder = folders.current();
  if (folder.isDefault) folder.volumeName = await volumeNameOf(folder.path);
  const [state, freeBytes, change] = await Promise.all([
    folders.currentState(), folders.freeSpace(), folders.change(),
  ]);
  const store = folders.store();
  const stored = await Promise.all(BUILTIN_MODELS.map((model) =>
    store.storedBytes(model).catch(() => ({ installed: 0, partial: 0 }))));
  return {
    folder: {
      path: folder.path, name: basename(folder.path), volumeName: folder.volumeName, isDefault: folder.isDefault,
      state, ...(state === "ready" ? {} : { message: modelFolderStateMessage(folder, state) }), freeBytes,
    },
    usedBytes: stored.reduce((sum, { installed, partial }) => sum + installed + partial, 0),
    downloaded: BUILTIN_MODELS.flatMap(({ id, name, task }, index) =>
      stored[index].installed ? [{ id, name, task, bytes: stored[index].installed }] : []),
    change,
  };
}

let macOSVersion: Promise<string> | undefined;

export async function builtinModelMachine(databasePath: string) {
  const system = platform();
  const chip = arch();
  if (system === "darwin" && chip === "arm64") {
    macOSVersion ??= exec("/usr/bin/sw_vers", ["-productVersion"], { timeout: 2_000 })
      .then(({ stdout }) => stdout.trim()).catch(() => "");
  }
  const [version, freeDiskBytes] = await Promise.all([
    macOSVersion ?? "",
    builtinModelFolders(databasePath).freeSpace().then((bytes) => bytes ?? 0),
  ]);
  return { platform: system, arch: chip, macOSVersion: version, memoryBytes: totalmem(), freeDiskBytes };
}
