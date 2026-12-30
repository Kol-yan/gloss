import { setTimeout as sleep } from "node:timers/promises";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { builtinExecutable } from "./availability";
import { BUILTIN_MODELS, type BuiltinModel, recommendBuiltinModels } from "./catalog";
import { launchBuiltinProcess, type BuiltinConnection, type BuiltinProcess } from "./process";
import { builtinModelMachine, builtinModelStore } from "./store";

const STARTUP_TIMEOUT_MS = 90_000;
const HEALTH_INTERVAL_MS = 10_000;
const HEALTH_TIMEOUT_MS = 3_000;
const HEALTH_MISSES = 4;
const STABLE_MS = 10 * 60_000;
const MAX_RESTARTS = 2;

const messages = {
  unsupported: "This Mac cannot run built-in models.",
  missing: "Download this model in Models to use it.",
  failed: "The built-in model stopped. Try again in Models.",
  busy: "Wait for the current built-in check to finish.",
};

export class BuiltinModelError extends Error {
  constructor(readonly reason: keyof typeof messages) {
    super(messages[reason]);
    this.name = "BuiltinModelError";
  }
}

interface RuntimeOptions {
  verifiedPath: (model: BuiltinModel, options?: { force: boolean }) => Promise<string | null>;
  launch: (weights: string, id: string) => BuiltinProcess;
  healthy: (connection: BuiltinConnection, signal: AbortSignal) => Promise<boolean>;
  now?: () => number;
  healthIntervalMs?: number;
  startupTimeoutMs?: number;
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
}

export class BuiltinModelServer {
  private loaded?: LoadedModel;
  private transition: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: RuntimeOptions) {}

  async use<T>(
    model: BuiltinModel, run: (connection: BuiltinConnection) => Promise<T>, signal?: AbortSignal,
  ): Promise<T> {
    const slot = await this.serialize(async () => {
      signal?.throwIfAborted();
      if (this.loaded && this.loaded.model.id !== model.id) {
        if (this.loaded.users) throw new BuiltinModelError("busy");
        await this.stopLoaded(this.loaded);
      }
      signal?.throwIfAborted();
      const loaded = this.select(model);
      loaded.users++;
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
    }
  }

  async stop(id: string): Promise<void> {
    await this.serialize(async () => {
      if (this.loaded?.model.id === id) await this.stopLoaded(this.loaded);
    });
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
    slot.lifetime.abort();
    await slot.process?.stop();
    await slot.ready.catch(() => undefined);
    this.loaded = undefined;
  }

  private start(slot: LoadedModel, restart: boolean): void {
    slot.connection = undefined;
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
const engine = globalThis as typeof globalThis & { glossBuiltinServer?: BuiltinModelServer };

async function runtime(id: string) {
  const config = getConfig();
  const executable = builtinExecutable();
  const model = BUILTIN_MODELS.find((item) => item.id === id);
  if (!model || !executable || !isEmbeddedLocalModeActive(config) || config.databasePath === ":memory:") {
    throw new BuiltinModelError("unsupported");
  }
  if (!engine.glossBuiltinServer) {
    const machine = await builtinModelMachine(config.databasePath);
    if (!recommendBuiltinModels(machine).supported) throw new BuiltinModelError("unsupported");
    engine.glossBuiltinServer ??= new BuiltinModelServer({
      verifiedPath: (artifact, options) => builtinModelStore().verifiedPath(artifact, options),
      launch: (path, alias) => launchBuiltinProcess(executable, path, alias),
      healthy,
    });
  }
  return { server: engine.glossBuiltinServer, model };
}

export async function withBuiltinModel<T>(
  id: string, use: (connection: BuiltinConnection) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const { server, model } = await runtime(id);
  return server.use(model, use, signal);
}

export async function retryBuiltinModel(id: string): Promise<void> {
  const { server, model } = await runtime(id);
  await server.retry(model);
}

export async function stopBuiltinModel(id: string): Promise<void> {
  await engine.glossBuiltinServer?.stop(id);
}

export function ownsBuiltinConnection(id: string, baseUrl: string | undefined, apiKey: string): boolean {
  return engine.glossBuiltinServer?.owns(id, baseUrl, apiKey) ?? false;
}
