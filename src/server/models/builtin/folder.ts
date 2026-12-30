import type { Dirent } from "node:fs";
import { opendir, lstat, readdir, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { getDb } from "@/server/db";
import type { ModelFolderErrorCode, ModelFolderState } from "@/shared/contracts";

const FOLDER_KEY = "builtin_model_folder";
const VOLUMES = "/Volumes";
export const MODEL_FOLDER_NAME = "gloss models";

// One folder for every model gloss downloads, whatever the model is for.
export interface ModelFolder {
  path: string;
  // Kept with the path: a disk that is not connected cannot be asked its name.
  volumeName: string;
  isDefault: boolean;
}

export function defaultModelDirectory(databasePath: string): string {
  const path = isAbsolute(databasePath) ? databasePath : `${process.cwd()}${sep}${databasePath}`;
  return normalize(`${dirname(path)}${sep}models`);
}

export function readModelFolder(databasePath: string): ModelFolder {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(FOLDER_KEY);
  if (typeof row?.value === "string") {
    try {
      const saved = JSON.parse(row.value) as Partial<ModelFolder>;
      if (typeof saved.path === "string" && isAbsolute(saved.path) && typeof saved.volumeName === "string") {
        return { path: saved.path, volumeName: saved.volumeName, isDefault: false };
      }
    } catch {
      // An unreadable choice is no choice.
    }
  }
  return { path: defaultModelDirectory(databasePath), volumeName: "", isDefault: true };
}

export function writeModelFolder(folder: ModelFolder): void {
  if (folder.isDefault) {
    getDb().prepare("DELETE FROM settings WHERE key = ?").run(FOLDER_KEY);
    return;
  }
  getDb().prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(FOLDER_KEY, JSON.stringify({ path: folder.path, volumeName: folder.volumeName }));
}

// Where macOS mounts the disk that holds this path, or null for the startup disk.
export function mountPoint(path: string): string | null {
  const [, root, volume] = path.split(sep);
  return `${sep}${root}` === VOLUMES && volume ? join(VOLUMES, volume) : null;
}

// A folder left in /Volumes under the name of a missing disk lies on the
// startup disk, on the same device as /Volumes itself.
async function isMounted(mount: string): Promise<boolean> {
  try {
    const [disk, volumes] = await Promise.all([
      lstat(/*turbopackIgnore: true*/ mount), lstat(/*turbopackIgnore: true*/ VOLUMES),
    ]);
    return disk.isDirectory() && disk.dev !== volumes.dev;
  } catch (error) {
    // macOS refused the question, so the disk is there.
    return isRefusal(error);
  }
}

export function isRefusal(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES";
}

// Asked again for every use, so a disk that comes back works at once. It never
// creates anything.
export async function modelFolderState(
  folder: ModelFolder, mounted: (mount: string) => Promise<boolean> = isMounted,
): Promise<ModelFolderState> {
  const mount = mountPoint(folder.path);
  if (mount && !await mounted(mount)) return "disconnected";
  try {
    if (!(await lstat(/*turbopackIgnore: true*/ folder.path)).isDirectory()) return "missing";
    // Only opening a folder shows whether macOS lets gloss read it.
    await (await opendir(/*turbopackIgnore: true*/ folder.path)).close();
    return "ready";
  } catch (error) {
    if (isRefusal(error)) return "no-access";
    // gloss makes its own default folder with the first download.
    if (folder.isDefault && (error as NodeJS.ErrnoException).code === "ENOENT") return "ready";
    return mount && !await mounted(mount) ? "disconnected" : "missing";
  }
}

export async function volumeNameOf(path: string): Promise<string> {
  const mount = mountPoint(path);
  if (mount) return basename(mount);
  const volumes = await readdir(/*turbopackIgnore: true*/ VOLUMES, { withFileTypes: true }).catch((): Dirent[] => []);
  for (const volume of volumes) {
    if (volume.isSymbolicLink() &&
      await readlink(/*turbopackIgnore: true*/ join(VOLUMES, volume.name)).catch(() => "") === sep) return volume.name;
  }
  return "Macintosh HD";
}

export function gigabytes(bytes: number): string {
  return `${Number((bytes / 1e9).toFixed(1))} GB`;
}

export function modelFolderStateMessage(folder: ModelFolder, state: Exclude<ModelFolderState, "ready">): string {
  const disk = folder.volumeName || "This disk";
  if (state === "disconnected") return `${disk} is not connected.`;
  if (state === "missing") return `The folder ${basename(folder.path)} is not on ${disk}.`;
  return `macOS does not let gloss open this folder. Allow it in System Settings, Privacy & Security, Files and Folders.`;
}

export class ModelFolderError extends Error {
  constructor(
    readonly code: ModelFolderErrorCode,
    volumeName = "",
    readonly space?: { requiredBytes: number; availableBytes: number },
  ) {
    super(modelFolderErrorMessage(code, volumeName, space));
    this.name = "ModelFolderError";
  }
}

export function modelFolderErrorMessage(
  code: ModelFolderErrorCode, volumeName: string, space?: { requiredBytes: number; availableBytes: number },
): string {
  const disk = volumeName || "This disk";
  switch (code) {
    case "busy": return "Wait until the current change to your models is finished.";
    case "disconnected": return `${disk} is not connected.`;
    case "read-only": return `gloss cannot save files on ${disk}. Choose another folder.`;
    case "no-access": return "macOS does not let gloss save files in this folder. Choose another folder.";
    case "not-enough-space": return space
      ? `${disk} needs ${gigabytes(space.requiredBytes)} of free space and has ${gigabytes(space.availableBytes)}.`
      : `${disk} does not have enough free space.`;
    case "interrupted": return "The move did not finish. Your models are still in the old folder.";
    case "integrity": return `The copy on ${disk} did not match. Your models are still in the old folder.`;
    case "storage": return "gloss could not use this folder. Choose another one.";
  }
}
