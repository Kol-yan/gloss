import { execFile } from "node:child_process";
import { arch, platform, totalmem } from "node:os";
import { dirname, isAbsolute, normalize, sep } from "node:path";
import { promisify } from "node:util";
import { getConfig } from "@/server/config";
import { availableModelBytes, ModelDownloadService } from "./download";

const exec = promisify(execFile);
const engine = globalThis as typeof globalThis & { glossModelStores?: Map<string, ModelDownloadService> };

export function builtinModelDirectory(databasePath: string): string {
  const path = isAbsolute(databasePath) ? databasePath : `${process.cwd()}${sep}${databasePath}`;
  return normalize(`${dirname(path)}${sep}models`);
}

export function builtinModelStore(databasePath = getConfig().databasePath): ModelDownloadService {
  const directory = builtinModelDirectory(databasePath);
  // Route bundles and the runtime share the same writer in the embedded engine.
  const stores = engine.glossModelStores ??= new Map();
  let store = stores.get(directory);
  if (!store) {
    store = new ModelDownloadService(directory);
    stores.set(directory, store);
  }
  return store;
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
    availableModelBytes(dirname(builtinModelDirectory(databasePath))).catch(() => 0),
  ]);
  return { platform: system, arch: chip, macOSVersion: version, memoryBytes: totalmem(), freeDiskBytes };
}
