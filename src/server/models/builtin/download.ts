import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, rename, rm, statfs } from "node:fs/promises";
import { normalize, sep } from "node:path";
import type { ModelDownloadStatus } from "@/shared/contracts";

export interface ModelArtifact {
  id: string;
  fileName: string;
  url: string;
  bytes: number;
  sha256: string;
}

export const MODEL_DISK_RESERVE_BYTES = 1_000_000_000;
const DOWNLOAD_IDLE_MS = 30_000;
const READ_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const WRITE_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type DownloadError = Extract<ModelDownloadStatus, { state: "error" }>;
type ActiveDownload = {
  model: ModelArtifact;
  path: string;
  transport: AbortController;
  paused: boolean;
  status: Extract<ModelDownloadStatus, { state: "downloading" | "checking" }>;
  done: Promise<void>;
};

export class TransferError extends Error {
  constructor(readonly error: DownloadError["error"]) {
    super(error);
  }
}

export async function availableModelBytes(directory: string): Promise<number> {
  const volume = await statfs(/*turbopackIgnore: true*/ directory, { bigint: true });
  return Number(volume.bsize * volume.bavail);
}

async function fileStats(path: string): Promise<BigIntStats | null> {
  try {
    const stats = await lstat(/*turbopackIgnore: true*/ path, { bigint: true });
    if (!stats.isFile()) throw new TransferError("storage");
    return stats;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function fingerprint(stats: BigIntStats): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
}

async function verifyFile(path: string, model: ModelArtifact, signal?: AbortSignal): Promise<BigIntStats | null> {
  const file = await open(/*turbopackIgnore: true*/ path, READ_FILE);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(model.bytes)) return null;
    const hash = createHash("sha256");
    // A stream made with an aborted signal throws outside this call.
    signal?.throwIfAborted();
    for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, signal })) {
      hash.update(chunk);
    }
    const after = await fileStats(path);
    return after && fingerprint(after) === fingerprint(before) && hash.digest("hex") === model.sha256
      ? after
      : null;
  } finally {
    await file.close();
  }
}

// Copies one file and returns the hash of what was read. The source is only read.
async function copyFile(
  source: string, target: string, signal: AbortSignal, onBytes: (bytes: number) => void,
): Promise<{ bytes: number; sha256: string }> {
  const input = await open(/*turbopackIgnore: true*/ source, READ_FILE);
  try {
    const output = await open(/*turbopackIgnore: true*/ target, WRITE_FILE | constants.O_TRUNC, 0o600);
    try {
      const hash = createHash("sha256");
      let bytes = 0;
      signal.throwIfAborted();
      for await (const chunk of input.createReadStream({ autoClose: false, highWaterMark: 4 * 1024 * 1024, signal })) {
        const data = chunk as Buffer;
        hash.update(data);
        for (let written = 0; written < data.length;) {
          const { bytesWritten } = await output.write(data, written, data.length - written);
          if (bytesWritten === 0) throw new TransferError("storage");
          written += bytesWritten;
        }
        bytes += data.length;
        onBytes(data.length);
      }
      await output.sync();
      return { bytes, sha256: hash.digest("hex") };
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

function validLength(response: Response, bytes: number): boolean {
  const length = response.headers.get("content-length");
  const encoding = response.headers.get("content-encoding");
  return (length === null || length === String(bytes)) && (encoding === null || encoding === "identity");
}

// Only the engine owns this store. HTTP clients supply a catalog ID, never an
// artifact URL, filename or checksum. There is one writer per folder. Every file
// name it touches carries the model's own checksum, so files of other programs
// in the same folder are never read, replaced or removed.
export class ModelDownloadService {
  private active?: ActiveDownload;
  private frozen = false;
  private readonly removing = new Set<string>();
  private readonly verified = new Map<string, string>();
  private readonly errors = new Map<string, DownloadError>();
  private readonly freeBytes: (directory: string) => Promise<number>;
  private readonly idleTimeoutMs: number;

  constructor(readonly directory: string, private readonly options: {
    // For a folder the person chose: whether it can be used right now. Such a
    // folder is never created here, because its disk may be missing.
    ready?: () => Promise<boolean>;
    freeBytes?: (directory: string) => Promise<number>;
    idleTimeoutMs?: number;
    // A download ended with a file that matches.
    onInstalled?: (model: ModelArtifact) => void;
  } = {}) {
    this.freeBytes = options.freeBytes ?? availableModelBytes;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DOWNLOAD_IDLE_MS;
  }

  private pathFor(model: ModelArtifact): string {
    // Pin the on-disk identity too, so a catalog update cannot resume old bytes.
    // These paths belong to the app's data directory at runtime.
    const name = `${model.id}-${model.sha256}-${model.fileName}`;
    return normalize(this.directory ? `${this.directory}${sep}${name}` : name);
  }

  private async directoryExists(): Promise<boolean> {
    if (this.options.ready) return this.options.ready();
    try {
      if (!(await lstat(/*turbopackIgnore: true*/ this.directory)).isDirectory()) throw new TransferError("storage");
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async status(model: ModelArtifact): Promise<ModelDownloadStatus> {
    const path = this.pathFor(model);
    if (this.active?.path === path) return this.active.status;
    if (this.options.ready && !await this.options.ready()) {
      // The disk may come back with the file intact.
      if (this.errors.get(path)?.error === "storage") this.errors.delete(path);
      return { state: "unavailable", bytes: 0 };
    }
    const error = this.errors.get(path);
    if (error) return error;
    try {
      if (!await this.directoryExists()) return { state: "missing", bytes: 0 };
      const installed = await fileStats(path);
      if (installed) {
        const verified = this.verified.get(path) === fingerprint(installed);
        return { state: verified ? "ready" : "unverified", bytes: Number(installed.size) };
      }
      const partial = await fileStats(`${path}.part`);
      return partial ? { state: "paused", bytes: Number(partial.size) } : { state: "missing", bytes: 0 };
    } catch {
      return { state: "error", error: "storage", bytes: 0 };
    }
  }

  start(model: ModelArtifact): boolean {
    const path = this.pathFor(model);
    if (this.frozen || this.removing.has(path)) return false;
    if (this.active) return this.active.path === path;
    this.errors.delete(path);
    const job: ActiveDownload = {
      model, path, transport: new AbortController(), paused: false,
      status: { state: "downloading", bytes: 0 },
      done: Promise.resolve(),
    };
    this.active = job;
    job.done = this.download(model, job).finally(() => { this.active = undefined; });
    return true;
  }

  async pause(model: ModelArtifact): Promise<void> {
    const job = this.active;
    if (job?.path !== this.pathFor(model)) return;
    job.paused = true;
    job.transport.abort();
    await job.done;
  }

  async verifiedPath(model: ModelArtifact, options: { force?: boolean } = {}): Promise<string | null> {
    const path = this.pathFor(model);
    if (this.active?.path === path || this.removing.has(path)) return null;
    return this.verifyInstalled(model, path, options.force === true);
  }

  async remove(model: ModelArtifact, options: {
    isSelected?: () => boolean;
    confirm?: boolean;
    beforeRemove?: () => Promise<void>;
  } = {}): Promise<"removed" | "confirmation-required" | "busy"> {
    const path = this.pathFor(model);
    if (this.frozen || this.removing.has(path)) return "busy";
    if (!options.confirm && options.isSelected?.()) return "confirmation-required";
    this.removing.add(path);
    try {
      await this.pause(model);
      if (!options.confirm && options.isSelected?.()) return "confirmation-required";
      await options.beforeRemove?.();
      if (this.options.ready && !await this.options.ready()) throw new TransferError("storage");
      if (await this.directoryExists()) {
        await rm(/*turbopackIgnore: true*/ `${path}.part`, { force: true });
        await rm(/*turbopackIgnore: true*/ path, { force: true });
      }
      this.verified.delete(path);
      this.errors.delete(path);
      return "removed";
    } finally {
      this.removing.delete(path);
    }
  }

  // While models move, their files stay readable here and nothing changes them.
  // Returns the download that was running, so the caller can continue it.
  async freeze(): Promise<ModelArtifact | null> {
    if (this.frozen || this.removing.size) throw new TransferError("storage");
    this.frozen = true;
    const model = this.active?.model ?? null;
    if (model) await this.pause(model);
    return model;
  }

  unfreeze(): void {
    this.frozen = false;
  }

  get busy(): boolean {
    return this.frozen || this.removing.size > 0;
  }

  get downloading(): boolean {
    return this.active !== undefined;
  }

  async storedBytes(model: ModelArtifact): Promise<{ installed: number; partial: number }> {
    if (!await this.directoryExists()) return { installed: 0, partial: 0 };
    const path = this.pathFor(model);
    const [installed, partial] = await Promise.all([fileStats(path), fileStats(`${path}.part`)]);
    return { installed: Number(installed?.size ?? 0), partial: Number(partial?.size ?? 0) };
  }

  // Takes a copy of what another folder holds of this model. The copy gets its
  // final name only after it was read back from this folder and matched.
  async receive(model: ModelArtifact, from: ModelDownloadService, options: {
    signal: AbortSignal;
    onBytes: (bytes: number) => void;
    onCheck: () => void;
  }): Promise<"copied" | "kept"> {
    const { signal } = options;
    const path = this.pathFor(model);
    const source = from.pathFor(model);
    const copy = `${path}.moving`;
    const [installed, partial] = await Promise.all([fileStats(source), fileStats(`${source}.part`)]);
    if (!installed && !partial) return "kept";
    if (await fileStats(path)) {
      options.onCheck();
      if (await this.verifyInstalled(model, path, false, signal)) return "kept";
      signal.throwIfAborted();
    }
    if (installed) {
      const read = await copyFile(source, copy, signal, options.onBytes);
      if (read.bytes !== model.bytes || read.sha256 !== model.sha256) {
        // The old file itself is damaged. It stays where it is.
        await rm(/*turbopackIgnore: true*/ copy, { force: true });
        return "kept";
      }
      options.onCheck();
      const verified = await verifyFile(copy, model, signal);
      if (!verified) throw new TransferError("integrity");
      signal.throwIfAborted();
      await rename(/*turbopackIgnore: true*/ copy, path);
      await this.rememberVerified(path, verified);
      this.errors.delete(path);
      return "copied";
    }
    const stored = Number((await fileStats(`${path}.part`))?.size ?? 0);
    if (stored >= Number(partial!.size)) return "kept";
    const read = await copyFile(`${source}.part`, copy, signal, options.onBytes);
    options.onCheck();
    if (!await verifyFile(copy, { ...model, ...read }, signal)) throw new TransferError("integrity");
    signal.throwIfAborted();
    await rename(/*turbopackIgnore: true*/ copy, `${path}.part`);
    return "copied";
  }

  // Removes an unfinished copy of a move.
  async dropCopy(model: ModelArtifact): Promise<void> {
    if (await this.directoryExists()) {
      await rm(/*turbopackIgnore: true*/ `${this.pathFor(model)}.moving`, { force: true });
    }
  }

  // Removes this folder's files of a model that the other folder holds in full.
  async dropWhatIsIn(other: ModelDownloadService, model: ModelArtifact): Promise<void> {
    if (!await this.directoryExists()) return;
    const path = this.pathFor(model);
    const kept = other.pathFor(model);
    const [installed, partial] = await Promise.all([fileStats(path), fileStats(`${path}.part`)]);
    if (!installed && !partial) return;
    const verified = await other.verifiedPath(model);
    const [keptFile, keptPartial] = await Promise.all([fileStats(kept), fileStats(`${kept}.part`)]);
    const same = (left: BigIntStats | null, right: BigIntStats | null) =>
      Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
    if (installed && verified && !same(installed, keptFile)) {
      await rm(/*turbopackIgnore: true*/ path, { force: true });
      this.verified.delete(path);
    }
    if (partial && !same(partial, keptPartial) && (verified || (keptPartial && keptPartial.size >= partial.size))) {
      await rm(/*turbopackIgnore: true*/ `${path}.part`, { force: true });
    }
    this.errors.delete(path);
  }

  private async rememberVerified(path: string, verified: BigIntStats): Promise<void> {
    const installed = await fileStats(path);
    if (installed && installed.ino === verified.ino && installed.dev === verified.dev &&
        installed.size === verified.size && installed.mtimeNs === verified.mtimeNs) {
      this.verified.set(path, fingerprint(installed));
    }
  }

  private async verifyInstalled(
    model: ModelArtifact, path: string, force: boolean, signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      if (!await this.directoryExists()) return null;
      const stats = await fileStats(path);
      if (!stats || this.removing.has(path)) return null;
      if (!force && this.verified.get(path) === fingerprint(stats)) return path;
      const verified = await verifyFile(path, model, signal);
      if (this.removing.has(path)) return null;
      if (verified) {
        this.verified.set(path, fingerprint(verified));
        this.errors.delete(path);
        return path;
      }
      const current = await fileStats(path);
      if (current && !this.removing.has(path) && fingerprint(current) === fingerprint(stats)) {
        this.verified.delete(path);
        this.errors.set(path, { state: "error", error: "integrity", bytes: 0 });
      }
    } catch (error) {
      if (!this.removing.has(path) && !signal?.aborted && (error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.verified.delete(path);
        this.errors.set(path, { state: "error", error: "storage", bytes: 0 });
      }
    }
    return null;
  }

  private async hasSpace(path: string, remaining: number, stored: number, reclaimable = 0): Promise<boolean> {
    const requiredBytes = remaining + MODEL_DISK_RESERVE_BYTES;
    const availableBytes = await this.freeBytes(this.directory) + reclaimable;
    if (availableBytes >= requiredBytes) return true;
    this.errors.set(path, { state: "error", error: "not-enough-space", bytes: stored, requiredBytes, availableBytes });
    return false;
  }

  private async download(model: ModelArtifact, job: ActiveDownload): Promise<void> {
    const { path, transport } = job;
    const partial = `${path}.part`;
    try {
      if (!this.options.ready) await mkdir(/*turbopackIgnore: true*/ this.directory, { recursive: true, mode: 0o700 });
      if (!await this.directoryExists()) throw new TransferError("storage");
      if (await fileStats(path)) {
        job.status = { state: "checking", bytes: model.bytes };
        if (await this.verifyInstalled(model, path, false, transport.signal)) {
          this.options.onInstalled?.(model);
          return;
        }
        transport.signal.throwIfAborted();
        await rm(/*turbopackIgnore: true*/ path);
      }
      const stored = Number((await fileStats(partial))?.size ?? 0);
      const offset = stored <= model.bytes ? stored : 0;
      job.status = { state: "downloading", bytes: offset };
      if (offset < model.bytes) {
        if (!await this.hasSpace(path, model.bytes - offset, stored, stored - offset)) return;
        if (!await this.transfer(model, job, partial, offset, stored)) return;
      }
      transport.signal.throwIfAborted();
      job.status = { state: "checking", bytes: model.bytes };
      const verified = await verifyFile(partial, model, transport.signal);
      if (!verified) throw new TransferError("integrity");
      transport.signal.throwIfAborted();
      await rename(/*turbopackIgnore: true*/ partial, path);
      await this.rememberVerified(path, verified);
      this.errors.delete(path);
      this.options.onInstalled?.(model);
    } catch (error) {
      let code = error instanceof TransferError ? error.error
        : (error as NodeJS.ErrnoException).code === "ENOSPC" ? "not-enough-space" : "storage";
      const partialBytes = Number((await fileStats(partial).catch(() => null))?.size ?? 0);
      if (job.paused) {
        this.errors.delete(path);
        return;
      }
      // Not a fault of the download: it goes on when the disk is back.
      if (this.options.ready && !await this.options.ready()) return;
      if (code === "integrity") {
        try {
          await rm(/*turbopackIgnore: true*/ partial, { force: true });
        } catch {
          code = "storage";
        }
      }
      this.errors.set(path, { state: "error", error: code, bytes: code === "integrity" ? 0 : partialBytes });
    }
  }

  private async transfer(
    model: ModelArtifact, job: ActiveDownload, partial: string, offset: number, stored: number,
  ): Promise<boolean> {
    const { signal } = job.transport;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watchNetwork = () => {
      clearTimeout(timer);
      timer = setTimeout(() => job.transport.abort(), this.idleTimeoutMs);
    };
    const request = async (from: number) => {
      watchNetwork();
      try {
        return await fetch(model.url, {
          method: "GET",
          signal,
          cache: "no-store",
          credentials: "omit",
          headers: { "Accept-Encoding": "identity", ...(from > 0 ? { Range: `bytes=${from}-` } : {}) },
        });
      } catch {
        throw new TransferError("interrupted");
      }
    };

    let response: Response | undefined;
    try {
      response = await request(offset);
      if (offset > 0 && (response.status === 200 || response.status === 416 ||
          (response.status === 206 && (response.headers.get("content-range") !==
            `bytes ${offset}-${model.bytes - 1}/${model.bytes}` || !validLength(response, model.bytes - offset))))) {
        await response.body?.cancel();
        clearTimeout(timer);
        if (!await this.hasSpace(job.path, model.bytes, stored, stored)) return false;
        offset = 0;
        response = await request(0);
      }
      if (response.status !== (offset > 0 ? 206 : 200) || !response.body) {
        throw new TransferError("interrupted");
      }
      if (!validLength(response, model.bytes - offset)) throw new TransferError("integrity");
      clearTimeout(timer);
      signal.throwIfAborted();
      const file = await open(/*turbopackIgnore: true*/ partial, WRITE_FILE | (offset > 0 ? constants.O_APPEND : constants.O_TRUNC), 0o600);
      const reader = response.body.getReader();
      try {
        if ((await file.stat()).size !== offset) throw new TransferError("storage");
        job.status = { state: "downloading", bytes: offset };
        while (true) {
          watchNetwork();
          const next = await reader.read().catch(() => { throw new TransferError("interrupted"); });
          clearTimeout(timer);
          if (next.done) break;
          if (offset + next.value.length > model.bytes) throw new TransferError("integrity");
          let written = 0;
          while (written < next.value.length) {
            const write = await file.write(next.value, written, next.value.length - written);
            if (write.bytesWritten === 0) throw new TransferError("storage");
            written += write.bytesWritten;
          }
          offset += written;
          job.status = { state: "downloading", bytes: offset };
          signal.throwIfAborted();
        }
        if (offset !== model.bytes) throw new TransferError("integrity");
        await file.sync();
      } finally {
        reader.releaseLock();
        await file.close();
      }
      return true;
    } finally {
      clearTimeout(timer);
      await response?.body?.cancel().catch(() => {});
    }
  }
}
