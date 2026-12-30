import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getDb, immediate } from "@/server/db";
import type { ModelFolderChange, ModelFolderErrorCode, ModelFolderState } from "@/shared/contracts";
import { availableModelBytes, MODEL_DISK_RESERVE_BYTES, ModelDownloadService, TransferError, type ModelArtifact } from "./download";
import {
  defaultModelDirectory, isRefusal, MODEL_FOLDER_NAME, ModelFolderError, modelFolderErrorMessage, modelFolderState,
  mountPoint, readModelFolder, volumeNameOf, writeModelFolder, type ModelFolder,
} from "./folder";

const CHANGE_KEY = "builtin_model_folder_change";

// Saved before each step, so a new start of gloss knows what the last one left.
// Until the state is "cleaning", the old folder is the one in use.
interface SavedChange {
  id: string;
  state: "proposed" | "moving" | "cleaning" | "failed";
  from: ModelFolder;
  to: ModelFolder;
  // The person chose a disk or a folder with other files in it: the models get
  // a folder of their own inside.
  create: boolean;
  // What the move added, so that cancelling takes away exactly that.
  created?: boolean;
  copied: string[];
  models: number;
  totalBytes: number;
  error?: ModelFolderErrorCode;
  space?: { requiredBytes: number; availableBytes: number };
}

interface Job {
  // Tidies up after an earlier run; a new choice waits for it.
  recovery: boolean;
  transport: AbortController;
  progress: { state: "copying" | "checking" | "finishing"; bytes: number };
  done: Promise<void>;
}

export interface ModelFolderOptions {
  databasePath: string;
  models: readonly ModelArtifact[];
  // Resolves when no running model holds the old file open.
  releaseModel: (id: string) => Promise<void>;
  state?: (folder: ModelFolder) => Promise<ModelFolderState>;
  freeBytes?: (directory: string) => Promise<number>;
  onInstalled?: (model: ModelArtifact) => void;
}

const isHidden = (name: string) => name.startsWith(".");

// The folder of the downloaded models and its change. One instance per engine.
export class ModelFolders {
  private readonly stores = new Map<string, ModelDownloadService>();
  private job?: Job;
  private proposing = false;
  private readonly state: (folder: ModelFolder) => Promise<ModelFolderState>;
  private readonly freeBytes: (directory: string) => Promise<number>;

  constructor(private readonly options: ModelFolderOptions) {
    this.state = options.state ?? modelFolderState;
    this.freeBytes = options.freeBytes ?? availableModelBytes;
  }

  current(): ModelFolder {
    return readModelFolder(this.options.databasePath);
  }

  currentState(): Promise<ModelFolderState> {
    return this.state(this.current());
  }

  store(folder: ModelFolder = this.current()): ModelDownloadService {
    const key = `${folder.isDefault}:${folder.path}`;
    let store = this.stores.get(key);
    if (!store) {
      store = new ModelDownloadService(folder.path, {
        freeBytes: this.freeBytes,
        onInstalled: this.options.onInstalled,
        ...(folder.isDefault ? {} : { ready: async () => await this.state(folder) === "ready" }),
      });
      this.stores.set(key, store);
    }
    return store;
  }

  async freeSpace(): Promise<number | null> {
    const folder = this.current();
    if (await this.state(folder) !== "ready") return null;
    // The default folder may not exist before the first download.
    return this.freeBytes(folder.isDefault ? dirname(folder.path) : folder.path).catch(() => null);
  }

  // Remembers the folder. It is used at once when there is nothing to move;
  // otherwise it waits for the person to confirm the move.
  async propose(chosen: string | null): Promise<void> {
    await this.recovered();
    if (this.job || this.proposing) throw new ModelFolderError("busy");
    this.proposing = true;
    try {
      // A new choice replaces an unfinished one, with whatever it had copied.
      await this.discard();
      const { to, create } = await this.target(chosen);
      const from = this.current();
      if (await sameFolder(from.path, to.path)) return;
      const source = this.store(from);
      if (source.busy) throw new ModelFolderError("busy");
      const contents = await this.contents(source);
      const base = create ? dirname(to.path) : to.path;
      await requireWritable(base, to.volumeName);
      const change: SavedChange = {
        id: randomUUID(), state: "proposed", from, to, create, copied: [],
        models: contents.filter(({ bytes }) => bytes > 0).length,
        totalBytes: contents.reduce((sum, { bytes }) => sum + bytes, 0),
      };
      if (change.totalBytes === 0 && !source.downloading) {
        if (create) await makeFolder(to.path);
        writeModelFolder(to);
        return;
      }
      await this.requireSpace(change, base);
      saveChange(change);
    } finally {
      this.proposing = false;
    }
  }

  // Starts the move the person confirmed, or tries a failed one again.
  start(id: string): boolean {
    const change = readChange();
    if (this.job || this.proposing || !change || change.id !== id ||
      (change.state !== "proposed" && change.state !== "failed")) return false;
    if (this.store(change.from).busy) return false;
    this.run({ state: "copying", bytes: 0 }, (job) => this.move(change, job));
    return true;
  }

  // Before the switch, cancelling leaves everything as it was. After it, the
  // models already work from the new folder and there is nothing to cancel.
  async cancel(id: string): Promise<boolean> {
    const change = readChange();
    if (!change || change.id !== id || change.state === "cleaning") return false;
    this.job?.transport.abort();
    await this.job?.done;
    if (readChange()?.state === "cleaning") return false;
    await this.discard();
    return true;
  }

  // Picks up what an earlier run of gloss left. Cheap when there is nothing.
  resume(): void {
    if (this.job || this.proposing) return;
    const change = readChange();
    if (change?.state === "moving") {
      saveChange({ ...change, state: "failed", error: "interrupted" });
      this.run({ state: "copying", bytes: 0 }, () => this.dropCopies(this.store(change.to)), true);
    } else if (change?.state === "cleaning") {
      this.run({ state: "finishing", bytes: change.totalBytes }, () => this.clean(change), true);
    }
  }

  async change(): Promise<ModelFolderChange | null> {
    const change = readChange();
    if (!change) return null;
    // The old disk is away. Its files are removed when it comes back.
    if (change.state === "cleaning" && await this.state(change.from) !== "ready") return null;
    const progress = change.state === "moving" || change.state === "cleaning" ? this.job?.progress : undefined;
    const state = progress?.state ??
      (change.state === "cleaning" ? "finishing" : change.state === "moving" ? "copying" : change.state);
    return {
      id: change.id, state,
      path: change.to.path, name: basename(change.to.path), volumeName: change.to.volumeName,
      models: change.models, totalBytes: change.totalBytes,
      bytes: Math.min(progress?.bytes ?? 0, change.totalBytes),
      ...(change.state === "failed" && change.error ? {
        error: change.error, message: modelFolderErrorMessage(change.error, change.to.volumeName, change.space),
      } : {}),
    };
  }

  async recovered(): Promise<void> {
    if (this.job?.recovery) await this.job.done;
  }

  // Resolves when no move is running; for tests and a clean stop.
  async settled(): Promise<void> {
    await this.job?.done;
  }

  private run(progress: Job["progress"], work: (job: Job) => Promise<void>, recovery = false): void {
    const job: Job = { recovery, transport: new AbortController(), progress, done: Promise.resolve() };
    this.job = job;
    job.done = work(job)
      .catch((error: unknown) => {
        console.warn("[gloss] model folder:", (error as NodeJS.ErrnoException)?.code ?? "failed");
      })
      .finally(() => { this.job = undefined; });
  }

  private async target(chosen: string | null): Promise<{ to: ModelFolder; create: boolean }> {
    if (chosen === null) {
      const path = defaultModelDirectory(this.options.databasePath);
      await mkdir(/*turbopackIgnore: true*/ path, { recursive: true, mode: 0o700 });
      return { to: { path, volumeName: await volumeNameOf(path), isDefault: true }, create: false };
    }
    if (!isAbsolute(chosen)) throw new ModelFolderError("storage");
    let volumeName = await volumeNameOf(chosen);
    try {
      const path = await realpath(/*turbopackIgnore: true*/ chosen);
      volumeName = await volumeNameOf(path);
      if (await sameFolder(path, defaultModelDirectory(this.options.databasePath))) return await this.target(null);
      const [folder, parent, names] = await Promise.all([
        lstat(/*turbopackIgnore: true*/ path), lstat(/*turbopackIgnore: true*/ dirname(path)),
        readdir(/*turbopackIgnore: true*/ path),
      ]);
      if (!folder.isDirectory()) throw new ModelFolderError("storage");
      const wholeDisk = path === mountPoint(path) || folder.dev !== parent.dev || path === dirname(path);
      const own = names.some((name) => this.options.models.some((model) => name.startsWith(`${model.id}-${model.sha256}-`)));
      const plain = !wholeDisk && (own || names.every(isHidden) || basename(path) === MODEL_FOLDER_NAME);
      if (plain) return { to: { path, volumeName, isDefault: false }, create: false };
      const inside = join(path, MODEL_FOLDER_NAME);
      const existing = await lstat(/*turbopackIgnore: true*/ inside).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (existing && !existing.isDirectory()) throw new ModelFolderError("storage");
      return { to: { path: inside, volumeName, isDefault: false }, create: !existing };
    } catch (error) {
      if (error instanceof ModelFolderError) throw error;
      throw new ModelFolderError(isRefusal(error) ? "no-access" : "storage", volumeName);
    }
  }

  private async contents(store: ModelDownloadService): Promise<{ model: ModelArtifact; bytes: number }[]> {
    return Promise.all(this.options.models.map(async (model) => {
      // An unreadable old folder has nothing gloss could move.
      const stored = await store.storedBytes(model).catch(() => ({ installed: 0, partial: 0 }));
      return { model, bytes: stored.installed || stored.partial };
    }));
  }

  private async requireSpace(change: SavedChange, directory: string): Promise<void> {
    const [contents, present] = await Promise.all([
      this.contents(this.store(change.from)), this.contents(this.store(change.to)),
    ]);
    const missing = contents.reduce((sum, { bytes }, index) => sum + (present[index].bytes >= bytes ? 0 : bytes), 0);
    if (missing === 0) return;
    const requiredBytes = missing + MODEL_DISK_RESERVE_BYTES;
    const availableBytes = await this.freeBytes(directory);
    if (availableBytes < requiredBytes) {
      throw new ModelFolderError("not-enough-space", change.to.volumeName, { requiredBytes, availableBytes });
    }
  }

  private async move(saved: SavedChange, job: Job): Promise<void> {
    const change: SavedChange = { ...saved, state: "moving", error: undefined, space: undefined };
    const { signal } = job.transport;
    const from = this.store(change.from);
    const to = this.store(change.to);
    saveChange(change);
    let running: ModelArtifact | null = null;
    let switched = false;
    try {
      running = await from.freeze();
      const base = change.create ? dirname(change.to.path) : change.to.path;
      // The disk may have gone since the person chose it. Nothing is created
      // in its place.
      const target = await this.state({ ...change.to, path: base, isDefault: false });
      if (target !== "ready") {
        throw new ModelFolderError(target === "missing" ? "storage" : target, change.to.volumeName);
      }
      await requireWritable(base, change.to.volumeName);
      if (change.create && await makeFolder(change.to.path)) {
        change.created = true;
        saveChange(change);
      }
      const contents = (await this.contents(from)).filter(({ bytes }) => bytes > 0);
      change.models = contents.length;
      change.totalBytes = contents.reduce((sum, { bytes }) => sum + bytes, 0);
      await this.requireSpace(change, change.to.path);
      let before = 0;
      for (const { model, bytes } of contents) {
        job.progress = { state: "copying", bytes: before };
        const result = await to.receive(model, from, {
          signal,
          onBytes: (count) => { job.progress.bytes += count; },
          onCheck: () => { job.progress.state = "checking"; },
        });
        before += bytes;
        if (result === "copied") {
          change.copied = [...new Set([...change.copied, model.id])];
          saveChange(change);
        }
      }
      signal.throwIfAborted();
      if (await this.state(change.to) !== "ready") throw new ModelFolderError("disconnected", change.to.volumeName);
      signal.throwIfAborted();
      // The one moment of the switch: both rows change together.
      change.state = "cleaning";
      immediate(() => {
        writeModelFolder(change.to);
        saveChange(change);
      }, getDb());
      switched = true;
    } catch (error) {
      await this.dropCopies(to);
      if (!signal.aborted) {
        const failure = await this.failure(error, change);
        saveChange({ ...change, state: "failed", error: failure.code, space: failure.space });
      }
    } finally {
      from.unfreeze();
    }
    if (!switched) {
      if (running) from.start(running);
      return;
    }
    job.progress = { state: "finishing", bytes: change.totalBytes };
    if (running) {
      await from.dropWhatIsIn(to, running).catch(() => undefined);
      to.start(running);
    }
    await this.clean(change);
  }

  private async failure(error: unknown, change: SavedChange): Promise<ModelFolderError> {
    if (error instanceof ModelFolderError) return error;
    // A pulled disk shows up as many different errors. Ask the folders first.
    if (await this.state(change.from) !== "ready") return new ModelFolderError("interrupted");
    const volumeName = change.to.volumeName;
    if (await this.state(change.to) === "disconnected") return new ModelFolderError("disconnected", volumeName);
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOSPC" || code === "EDQUOT") return new ModelFolderError("not-enough-space", volumeName);
    if (code === "EROFS") return new ModelFolderError("read-only", volumeName);
    if (isRefusal(error)) return new ModelFolderError("no-access", volumeName);
    return new ModelFolderError(error instanceof TransferError && error.error === "integrity" ? "integrity" : "interrupted", volumeName);
  }

  // Removes the old files, each only after its copy in the folder now in use
  // was verified. An old disk that is away is asked again later.
  private async clean(change: SavedChange): Promise<void> {
    const from = this.store(change.from);
    const to = this.store(change.to);
    if (this.current().path !== change.to.path) {
      clearChange(change.id);
      return;
    }
    const reachable = async () =>
      await this.state(change.from) === "ready" && await this.state(change.to) === "ready";
    if (!await reachable()) return;
    try {
      for (const { model, bytes } of await this.contents(from)) {
        if (bytes === 0) continue;
        await this.options.releaseModel(model.id);
        await from.dropWhatIsIn(to, model);
      }
    } catch (error) {
      if (!await reachable()) return;
      console.warn("[gloss] old model files stay:", (error as NodeJS.ErrnoException)?.code ?? "failed");
    }
    if (await reachable()) clearChange(change.id);
  }

  // Forgets a change that never happened and takes away what it copied, as
  // long as the old folder still has the same model.
  private async discard(): Promise<void> {
    const change = readChange();
    if (!change) return;
    if (change.state !== "cleaning") {
      const to = this.store(change.to);
      const from = this.store(change.from);
      if (await this.state(change.to) === "ready") {
        await this.dropCopies(to);
        for (const model of this.options.models) {
          if (change.copied.includes(model.id)) await to.dropWhatIsIn(from, model).catch(() => undefined);
        }
        // Fails when anything is inside, and then the folder stays.
        if (change.created) await rmdir(/*turbopackIgnore: true*/ change.to.path).catch(() => undefined);
      }
    }
    clearChange(change.id);
  }

  private async dropCopies(store: ModelDownloadService): Promise<void> {
    for (const model of this.options.models) await store.dropCopy(model).catch(() => undefined);
  }
}

async function sameFolder(left: string, right: string): Promise<boolean> {
  if (left === right) return true;
  try {
    const [a, b] = await Promise.all([
      lstat(/*turbopackIgnore: true*/ left, { bigint: true }), lstat(/*turbopackIgnore: true*/ right, { bigint: true }),
    ]);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

// Not recursive: a missing parent means a missing disk.
async function makeFolder(path: string): Promise<boolean> {
  try {
    await mkdir(/*turbopackIgnore: true*/ path, { mode: 0o700 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

// Permission bits do not tell the truth about every disk; one empty file does.
async function requireWritable(directory: string, volumeName: string): Promise<void> {
  const probe = join(directory, `.gloss-write-check-${randomBytes(8).toString("hex")}`);
  try {
    const file = await open(
      /*turbopackIgnore: true*/ probe, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600,
    );
    await file.close();
    await rm(/*turbopackIgnore: true*/ probe, { force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ModelFolderError(code === "EROFS" ? "read-only" : isRefusal(error) ? "no-access"
      : code === "ENOSPC" ? "not-enough-space" : "storage", volumeName);
  }
}

function readChange(): SavedChange | null {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(CHANGE_KEY);
  if (typeof row?.value !== "string") return null;
  try {
    const change = JSON.parse(row.value) as SavedChange;
    return typeof change.id === "string" && change.from?.path && change.to?.path && Array.isArray(change.copied) ? change : null;
  } catch {
    return null;
  }
}

function saveChange(change: SavedChange): void {
  getDb().prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(CHANGE_KEY, JSON.stringify(change));
}

function clearChange(id: string): void {
  if (readChange()?.id === id) getDb().prepare("DELETE FROM settings WHERE key = ?").run(CHANGE_KEY);
}
