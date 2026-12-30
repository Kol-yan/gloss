import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import type { BuiltinIdleMinutes } from "@/shared/contracts";
import { builtinExecutable } from "./availability";
import { BUILTIN_MODELS, type BuiltinModel, recommendBuiltinModels } from "./catalog";
import { defaultModelDirectory, modelFolderStateMessage } from "./folder";
import { launchBuiltinProcess, type BuiltinConnection, type BuiltinProcess } from "./process";
import { readBuiltinIdleMinutes } from "./preferences";
import { builtinModelFolders, builtinModelMachine, builtinModelStore } from "./store";

const STARTUP_TIMEOUT_MS = 90_000;
const HEALTH_INTERVAL_MS = 10_000;
const HEALTH_TIMEOUT_MS = 3_000;
const HEALTH_MISSES = 4;
const STABLE_MS = 10 * 60_000;
const MAX_RESTARTS = 2;
const MEASUREMENT_IDLE_MS = 2_000;
const PRESSURE_IDLE_MS = { warning: 60_000, critical: 10_000 };

export type BuiltinMemoryPressure = "normal" | keyof typeof PRESSURE_IDLE_MS;

const messages = {
  unsupported: "This Mac cannot run this model.",
  missing: "Download the model for Writing in Settings, Models.",
  failed: "The model on this Mac stopped. Try again in Settings, Models.",
  busy: "Wait for the current check to finish.",
  // The folder with the models cannot be used now; its disk may be away.
  unavailable: "gloss cannot open the folder with this model.",
};

export class BuiltinModelError extends Error {
  constructor(readonly reason: keyof typeof messages, message = messages[reason]) {
    super(message);
    this.name = "BuiltinModelError";
  }
}

export function isBuiltinFolderAway(error: unknown): boolean {
  return error instanceof BuiltinModelError && error.reason === "unavailable";
}

interface RuntimeOptions {
  verifiedPath: (model: BuiltinModel, options?: { force: boolean }) => Promise<string | null>;
  launch: (weights: string, id: string) => BuiltinProcess;
  healthy: (connection: BuiltinConnection, signal: AbortSignal) => Promise<boolean>;
  now?: () => number;
  healthIntervalMs?: number;
  startupTimeoutMs?: number;
  idleMinutes?: BuiltinIdleMinutes;
  measure?: (model: BuiltinModel, signal: AbortSignal) => Promise<void>;
}

interface LoadedModel {
  model: BuiltinModel;
  lifetime: AbortController;
  ready: Promise<BuiltinConnection>;
  connection?: BuiltinConnection;
  process?: BuiltinProcess;
  failure?: BuiltinModelError["reason"];
  restarts: number;
  users: number;
  idleSince?: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  measurementStarted?: boolean;
}

export class BuiltinModelServer {
  private loaded?: LoadedModel;
  private transition: Promise<unknown> = Promise.resolve();
  private idleMinutes: BuiltinIdleMinutes;
  private pressure: BuiltinMemoryPressure = "normal";

  constructor(private readonly options: RuntimeOptions) {
    this.idleMinutes = options.idleMinutes ?? 15;
  }

  async use<T>(
    model: BuiltinModel, run: (connection: BuiltinConnection) => Promise<T>, signal?: AbortSignal,
  ): Promise<T> {
    const slot = await this.serialize(async () => {
      signal?.throwIfAborted();
      const loaded = await this.prepare(model);
      signal?.throwIfAborted();
      loaded.users++;
      this.scheduleIdle(loaded);
      return loaded;
    });
    try {
      const connection = await abortable(slot.ready, signal);
      const callSignal = signal ? AbortSignal.any([connection.signal, signal]) : connection.signal;
      if (connection.signal.aborted) throw new BuiltinModelError("failed");
      callSignal.throwIfAborted();
      return await run({ ...connection, signal: callSignal });
    } finally {
      slot.users--;
      if (slot.users === 0) this.markIdle(slot);
    }
  }

  async stop(id: string): Promise<void> {
    await this.serialize(async () => {
      if (this.loaded?.model.id !== id) return;
      if (this.loaded.users && this.loaded.connection?.signal.aborted === false) throw new BuiltinModelError("busy");
      await this.stopLoaded(this.loaded);
    });
  }

  hasFailed(id: string): boolean {
    return this.loaded?.model.id === id && this.loaded.failure === "failed";
  }

  owns(id: string, baseUrl: string | undefined, apiKey: string): boolean {
    const slot = this.loaded;
    const connection = slot?.connection;
    return Boolean(slot?.model.id === id && connection && !connection.signal.aborted &&
      connection.baseUrl === baseUrl && connection.apiKey === apiKey);
  }

  async retry(model: BuiltinModel): Promise<void> {
    const slot = await this.serialize(async () => {
      if (this.loaded?.failure || this.loaded?.model.id !== model.id) {
        if (this.loaded?.users) throw new BuiltinModelError("busy");
        if (this.loaded) await this.stopLoaded(this.loaded);
      }
      return this.select(model);
    });
    await slot.ready;
  }

  async warm(model: BuiltinModel, signal: AbortSignal): Promise<boolean> {
    const slot = await this.serialize(async () => {
      signal.throwIfAborted();
      const loaded = await this.prepare(model);
      this.markIdle(loaded);
      return loaded;
    });
    // Keep browser extension requests shorter than a cold model launch. This
    // wait carries no writing and disconnecting does not cancel a shared load.
    const pending = AbortSignal.timeout(10_000);
    try {
      await abortable(slot.ready, AbortSignal.any([signal, pending]));
      return true;
    } catch (error) {
      if (!signal.aborted && pending.aborted && error === pending.reason) return false;
      throw error;
    }
  }

  setIdleMinutes(minutes: BuiltinIdleMinutes): void {
    this.idleMinutes = minutes;
    if (this.loaded) this.scheduleIdle(this.loaded);
  }

  setMemoryPressure(pressure: BuiltinMemoryPressure): void {
    this.pressure = pressure;
    if (this.loaded) this.scheduleIdle(this.loaded);
  }

  private async prepare(model: BuiltinModel): Promise<LoadedModel> {
    if (this.loaded && this.loaded.model.id !== model.id) {
      if (this.loaded.users) throw new BuiltinModelError("busy");
      await this.stopLoaded(this.loaded);
    }
    return this.select(model);
  }

  private now(): number {
    return this.options.now?.() ?? performance.now();
  }

  private markIdle(slot: LoadedModel): void {
    if (slot.users || this.loaded !== slot || slot.lifetime.signal.aborted) return;
    slot.idleSince = this.now();
    this.scheduleIdle(slot);
  }

  private idleDelay(): number {
    const configured = this.idleMinutes === "never" ? Infinity : this.idleMinutes * 60_000;
    return this.pressure === "normal" ? configured : Math.min(configured, PRESSURE_IDLE_MS[this.pressure]);
  }

  private scheduleIdle(slot: LoadedModel): void {
    clearTimeout(slot.idleTimer);
    if (this.loaded !== slot || slot.lifetime.signal.aborted || slot.connection?.signal.aborted !== false ||
      slot.users || slot.idleSince === undefined) return;
    const since = slot.idleSince;
    const canMeasure = () => Boolean(this.options.measure && !slot.measurementStarted && this.pressure === "normal");
    const delay = Math.min(this.idleDelay(), canMeasure() ? MEASUREMENT_IDLE_MS : Infinity);
    if (!Number.isFinite(delay)) return;
    slot.idleTimer = setTimeout(() => {
      void this.serialize(async () => {
        const connection = slot.connection;
        if (this.loaded !== slot || !connection || connection.signal.aborted || slot.lifetime.signal.aborted ||
          slot.users || slot.idleSince !== since) return;
        const idle = this.now() - since;
        if (idle >= this.idleDelay()) {
          await this.stopLoaded(slot);
        } else if (idle >= MEASUREMENT_IDLE_MS && canMeasure()) {
          slot.measurementStarted = true;
          slot.users++;
          const signal = AbortSignal.any([connection.signal, slot.lifetime.signal]);
          // This callback can take its own request leases. It must not run
          // inside the serialized transition that admits those requests.
          void Promise.resolve().then(() => this.options.measure?.(slot.model, signal))
            .catch(() => undefined)
            .finally(() => {
              slot.users--;
              if (slot.users === 0) this.markIdle(slot);
            });
        } else {
          this.scheduleIdle(slot);
        }
      }).catch(() => undefined);
    }, Math.max(0, delay - (this.now() - since)));
    slot.idleTimer.unref();
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.transition.then(work, work);
    this.transition = next.catch(() => undefined);
    return next;
  }

  private select(model: BuiltinModel): LoadedModel {
    if (this.loaded && this.loaded.failure !== "missing") return this.loaded;
    const slot: LoadedModel = {
      model, lifetime: new AbortController(), ready: undefined!, restarts: 0, users: 0,
    };
    this.loaded = slot;
    this.start(slot, false);
    return slot;
  }

  private async stopLoaded(slot: LoadedModel): Promise<void> {
    clearTimeout(slot.idleTimer);
    slot.lifetime.abort();
    await slot.process?.stop();
    await slot.ready.catch(() => undefined);
    this.loaded = undefined;
  }

  private start(slot: LoadedModel, restart: boolean): void {
    clearTimeout(slot.idleTimer);
    slot.connection = undefined;
    slot.measurementStarted = false;
    slot.ready = this.open(slot, restart).catch((error: unknown) => {
      const failure = error instanceof BuiltinModelError ? error : new BuiltinModelError("failed");
      slot.failure = failure.reason;
      throw failure;
    });
    // Restarts also happen between requests.
    void slot.ready.catch(() => undefined);
  }

  private async open(slot: LoadedModel, restart: boolean): Promise<BuiltinConnection> {
    const signal = slot.lifetime.signal;
    while (!signal.aborted) {
      if (restart && slot.restarts++ >= MAX_RESTARTS) break;
      const path = await this.options.verifiedPath(slot.model);
      signal.throwIfAborted();
      if (!path) throw new BuiltinModelError("missing");
      try {
        const child = this.options.launch(path, slot.model.id);
        slot.process = child;
        const startup = AbortSignal.any([signal, AbortSignal.timeout(this.options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS)]);
        const connection = await abortable(child.connection, startup);
        const probe = AbortSignal.any([startup, connection.signal]);
        while (!await this.options.healthy(connection, probe)) {
          await sleep(150, undefined, { signal: probe, ref: false });
        }
        probe.throwIfAborted();
        slot.connection = connection;
        this.monitor(slot, child, connection);
        this.markIdle(slot);
        return connection;
      } catch {
        await slot.process?.stop();
        slot.process = undefined;
        signal.throwIfAborted();
        // A model that cannot be loaded may have changed even when its
        // recorded size and modification time still match.
        if (!await this.options.verifiedPath(slot.model, { force: true })) throw new BuiltinModelError("missing");
        restart = true;
      }
    }
    throw new BuiltinModelError("failed");
  }

  private monitor(slot: LoadedModel, child: BuiltinProcess, connection: BuiltinConnection): void {
    const now = this.options.now ?? (() => performance.now());
    let stableSince = now();
    let misses = 0;
    const timer = setInterval(() => {
      if (slot.users) {
        misses = 0;
        return;
      }
      void this.options.healthy(connection, connection.signal).then((healthy) => {
        if (connection.signal.aborted || slot.lifetime.signal.aborted) return;
        if (slot.users) {
          misses = 0;
        } else if (healthy) {
          misses = 0;
          if (now() - stableSince >= STABLE_MS) slot.restarts = 0;
        } else {
          stableSince = now();
          if (++misses >= HEALTH_MISSES) void child.stop();
        }
      }).catch(() => undefined);
    }, this.options.healthIntervalMs ?? HEALTH_INTERVAL_MS);
    timer.unref();
    void child.exited.then(() => {
      clearInterval(timer);
      if (!slot.lifetime.signal.aborted) this.start(slot, true);
    });
  }
}

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function healthy(connection: BuiltinConnection, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`${connection.baseUrl}/health`, {
      cache: "no-store", redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

// Next route bundles share a single process and model lifecycle.
const engine = globalThis as typeof globalThis & {
  glossBuiltinServer?: BuiltinModelServer;
  glossBuiltinMemoryPressure?: BuiltinMemoryPressure;
};

async function runtime(id: string) {
  const config = getConfig();
  const executable = builtinExecutable();
  const model = BUILTIN_MODELS.find((item) => item.id === id);
  if (!model || !executable || !isEmbeddedLocalModeActive(config) || config.databasePath === ":memory:") {
    throw new BuiltinModelError("unsupported");
  }
  builtinModelFolders().resume();
  await requireModelFolder(id);
  if (!engine.glossBuiltinServer) {
    const machine = await builtinModelMachine(config.databasePath);
    const recommendation = recommendBuiltinModels(machine);
    if (!recommendation.supported) throw new BuiltinModelError("unsupported");
    engine.glossBuiltinServer ??= new BuiltinModelServer({
      verifiedPath: (artifact, options) => builtinModelStore().verifiedPath(artifact, options),
      launch: (path, alias) => launchBuiltinProcess(executable, path, alias,
        dirname(defaultModelDirectory(config.databasePath))),
      healthy,
      idleMinutes: readBuiltinIdleMinutes(recommendation.idleMinutes),
      measure: async (artifact, signal) => {
        const { measureBuiltinLatency } = await import("./benchmark");
        await measureBuiltinLatency(artifact, signal);
      },
    });
    engine.glossBuiltinServer.setMemoryPressure(engine.glossBuiltinMemoryPressure ?? "normal");
  }
  return { server: engine.glossBuiltinServer, model };
}

// A model already in memory reads its file from the disk as it works, so it
// cannot answer without the disk. It is stopped, and the next check after the
// disk is back starts it again.
async function requireModelFolder(id: string): Promise<void> {
  const folders = builtinModelFolders();
  const state = await folders.currentState();
  if (state === "ready") return;
  void engine.glossBuiltinServer?.stop(id).catch(() => undefined);
  throw new BuiltinModelError("unavailable", modelFolderStateMessage(folders.current(), state));
}

export async function warmBuiltinModel(id: string, signal: AbortSignal): Promise<boolean> {
  const { server, model } = await runtime(id);
  return server.warm(model, signal);
}

export function reconcileBuiltinIdleMinutes(value: BuiltinIdleMinutes): void {
  engine.glossBuiltinServer?.setIdleMinutes(value);
}

export function applyBuiltinMemoryPressure(pressure: BuiltinMemoryPressure): void {
  engine.glossBuiltinMemoryPressure = pressure;
  engine.glossBuiltinServer?.setMemoryPressure(pressure);
}

export async function withBuiltinModel<T>(
  id: string, use: (connection: BuiltinConnection) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const { server, model } = await runtime(id);
  try {
    return await server.use(model, use, signal);
  } catch (error) {
    // The disk can go away in the middle of a check.
    if (!signal?.aborted) await requireModelFolder(id);
    throw error;
  }
}

export async function retryBuiltinModel(id: string): Promise<void> {
  const { server, model } = await runtime(id);
  await server.retry(model);
}

export function hasBuiltinModelStopped(id: string): boolean {
  return engine.glossBuiltinServer?.hasFailed(id) ?? false;
}

export async function stopBuiltinModel(id: string): Promise<void> {
  await engine.glossBuiltinServer?.stop(id);
}

export function ownsBuiltinConnection(id: string, baseUrl: string | undefined, apiKey: string): boolean {
  return engine.glossBuiltinServer?.owns(id, baseUrl, apiKey) ?? false;
}
