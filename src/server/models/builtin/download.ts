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
  path: string;
  transport: AbortController;
  paused: boolean;
  status: Extract<ModelDownloadStatus, { state: "downloading" | "checking" }>;
  done: Promise<void>;
};

class TransferError extends Error {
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

function validLength(response: Response, bytes: number): boolean {
  const length = response.headers.get("content-length");
  const encoding = response.headers.get("content-encoding");
  return (length === null || length === String(bytes)) && (encoding === null || encoding === "identity");
}

// Only the engine owns this store. HTTP clients supply a catalog ID, never an
// artifact URL, filename or checksum. There is one writer per data directory.
export class ModelDownloadService {
  private active?: ActiveDownload;
  private readonly removing = new Set<string>();
  private readonly verified = new Map<string, string>();
  private readonly errors = new Map<string, DownloadError>();
  private readonly freeBytes: (directory: string) => Promise<number>;
  private readonly idleTimeoutMs: number;

  constructor(private readonly directory: string, options: {
    freeBytes?: (directory: string) => Promise<number>;
    idleTimeoutMs?: number;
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
    if (this.removing.has(path)) return false;
    if (this.active) return this.active.path === path;
    this.errors.delete(path);
    const job: ActiveDownload = {
      path, transport: new AbortController(), paused: false,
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
    if (this.removing.has(path)) return "busy";
    if (!options.confirm && options.isSelected?.()) return "confirmation-required";
    this.removing.add(path);
    try {
      await this.pause(model);
      if (!options.confirm && options.isSelected?.()) return "confirmation-required";
      await options.beforeRemove?.();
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
      await mkdir(/*turbopackIgnore: true*/ this.directory, { recursive: true, mode: 0o700 });
      if (!await this.directoryExists()) throw new TransferError("storage");
      if (await fileStats(path)) {
        job.status = { state: "checking", bytes: model.bytes };
        if (await this.verifyInstalled(model, path, false, transport.signal)) return;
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
      const installed = await fileStats(path);
      if (installed && installed.ino === verified.ino && installed.dev === verified.dev &&
          installed.size === verified.size && installed.mtimeNs === verified.mtimeNs) {
        this.verified.set(path, fingerprint(installed));
      }
      this.errors.delete(path);
    } catch (error) {
      let code = error instanceof TransferError ? error.error : "storage";
      const partialBytes = Number((await fileStats(partial).catch(() => null))?.size ?? 0);
      if (job.paused) {
        this.errors.delete(path);
        return;
      }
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
