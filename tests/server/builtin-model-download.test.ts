import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MODEL_DISK_RESERVE_BYTES,
  ModelDownloadService,
  type ModelArtifact,
} from "../../src/server/models/builtin/download";

type DownloadStatus = Awaited<ReturnType<ModelDownloadService["status"]>>;

type RequestObservation = {
  count: number;
  method: string | undefined;
  range: string | undefined;
};

type FakeServer = {
  baseUrl: string;
  requests: RequestObservation[];
  server: Server;
};

const servers: Server[] = [];
const roots: string[] = [];

afterEach(async () => {
  const openServers = servers.splice(0);
  await Promise.all(openServers.map(async (server) => {
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }));

  const temporaryRoots = roots.splice(0);
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("built-in model downloads", { timeout: 30_000 }, () => {
  it("does not fetch on construction or status and exposes only a complete verified file", async () => {
    const content = Buffer.from("a small local model fixture with a complete checksum");
    const prefix = content.subarray(0, 19);
    const root = await makeRoot();
    let heldResponse: ServerResponse | undefined;
    const responseStarted = deferred<void>();
    const fake = await startFakeServer((_request, response) => {
      response.writeHead(200, { "content-length": String(content.length) });
      response.write(prefix);
      heldResponse = response;
      responseStarted.resolve();
    });
    const model = artifactFor(fake, content);
    const service = makeService(root);

    expect((await service.status(model)).state).toBe("missing");
    expect(fake.requests).toHaveLength(0);
    expect(service.start(model)).toBe(true);
    await responseStarted.promise;
    const partial = await waitForPartial(root, prefix.length);

    expect(partial.data.subarray(0, prefix.length)).toEqual(prefix);
    expect((await service.status(model)).state).toBe("downloading");
    expect(await service.verifiedPath(model)).toBeNull();

    service.start(model);
    heldResponse?.end(content.subarray(prefix.length));

    await waitForState(service, model, "ready");
    const path = await service.verifiedPath(model);
    expect(path).not.toBeNull();
    expect(await readFile(path!)).toEqual(content);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].range).toBeUndefined();
  });

  it("keeps downloaded bytes after a broken connection and resumes with a byte range", async () => {
    const content = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    const prefix = content.subarray(0, 13);
    const root = await makeRoot();
    let firstResponse: ServerResponse | undefined;
    const firstResponseStarted = deferred<void>();
    const fake = await startFakeServer((request, response, observation) => {
      if (fakeRequestNumber(observation, 1)) {
        response.writeHead(200, { "content-length": String(content.length) });
        response.write(prefix);
        firstResponse = response;
        firstResponseStarted.resolve();
        return;
      }

      sendRangeResponse(request, response, content);
    });
    const model = artifactFor(fake, content);
    const service = makeService(root);

    expect(service.start(model)).toBe(true);
    await firstResponseStarted.promise;
    const partial = await waitForPartial(root, prefix.length);
    firstResponse?.destroy();

    const interrupted = await waitForState(service, model, "error");
    expect(interrupted.error).toBe("interrupted");
    expect(interrupted.bytes).toBeGreaterThanOrEqual(prefix.length);
    expect((await readFile(partial.path))).toEqual(prefix);

    expect(service.start(model)).toBe(true);
    await waitForState(service, model, "ready");

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0].range).toBeUndefined();
    expect(fake.requests[1].range).toBe(`bytes=${prefix.length}-`);
    expect(await readFile((await service.verifiedPath(model))!)).toEqual(content);
  });

  it.each(["same instance", "new instance"] as const)("pauses and resumes after a %s boundary", async (restartKind) => {
    const content = Buffer.from("pause and resume preserve a verified local fixture");
    const prefix = content.subarray(0, 16);
    const root = await makeRoot();
    let firstResponse: ServerResponse | undefined;
    const firstResponseStarted = deferred<void>();
    const fake = await startFakeServer((_request, response, observation) => {
      if (fakeRequestNumber(observation, 1)) {
        response.writeHead(200, { "content-length": String(content.length) });
        response.write(prefix);
        firstResponse = response;
        firstResponseStarted.resolve();
        return;
      }

      sendRangeResponseFromObservation(observation, response, content);
    });
    const model = artifactFor(fake, content);
    const originalService = makeService(root);

    expect(originalService.start(model)).toBe(true);
    await firstResponseStarted.promise;
    const partial = await waitForPartial(root, prefix.length);
    await originalService.pause(model);

    const paused: DownloadStatus = await waitForState(originalService, model, "paused");
    expect(paused.bytes).toBeGreaterThanOrEqual(prefix.length);
    expect(await readFile(partial.path)).toEqual(prefix);

    const service = restartKind === "new instance" ? makeService(root) : originalService;
    if (restartKind === "new instance") {
      const restored = await service.status(model);
      expect(restored.state).not.toBe("downloading");
      expect(restored.bytes).toBeGreaterThanOrEqual(prefix.length);
      expect(fake.requests).toHaveLength(1);
    }

    expect(service.start(model)).toBe(true);
    await waitForState(service, model, "ready");

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].range).toBe(`bytes=${prefix.length}-`);
    expect(await readFile((await service.verifiedPath(model))!)).toEqual(content);
    firstResponse?.destroy();
  });

  it.each(["ignored", "refused", "malformed"] as const)("falls back to one full request when a range is %s", async (rangeResult) => {
    const content = Buffer.from("a partial fixture must be replaced by one full response");
    const prefix = content.subarray(0, 15);
    const root = await makeRoot();
    let firstResponse: ServerResponse | undefined;
    const firstResponseStarted = deferred<void>();
    const fake = await startFakeServer((request, response, observation) => {
      if (fakeRequestNumber(observation, 1)) {
        response.writeHead(200, { "content-length": String(content.length) });
        response.write(prefix);
        firstResponse = response;
        firstResponseStarted.resolve();
        return;
      }

      if (observation.range) {
        if (rangeResult === "ignored") {
          response.writeHead(200, { "content-length": String(content.length) });
          response.end(content);
        } else if (rangeResult === "refused") {
          response.writeHead(416, { "content-range": `bytes */${content.length}` });
          response.end();
        } else {
          const tail = content.subarray(prefix.length);
          response.writeHead(206, {
            "content-range": `bytes ${prefix.length + 1}-${content.length - 1}/${content.length}`,
            "content-length": String(tail.length),
          });
          response.end(tail);
        }
        return;
      }

      sendFullResponse(response, content);
    });
    const model = artifactFor(fake, content);
    const service = makeService(root);

    expect(service.start(model)).toBe(true);
    await firstResponseStarted.promise;
    await waitForPartial(root, prefix.length);
    await service.pause(model);

    expect(service.start(model)).toBe(true);
    await waitForState(service, model, "ready");

    expect(fake.requests).toHaveLength(3);
    expect(fake.requests[0].range).toBeUndefined();
    expect(fake.requests[1].range).toBe(`bytes=${prefix.length}-`);
    expect(fake.requests[2].range).toBeUndefined();
    expect(await readFile((await service.verifiedPath(model))!)).toEqual(content);
    firstResponse?.destroy();
  });

  it("checks free space against the remaining bytes before resuming", async () => {
    const content = Buffer.from("only the bytes that remain should need free space");
    const prefix = content.subarray(0, 18);
    const remaining = content.length - prefix.length;
    const root = await makeRoot();
    let availableBytes = MODEL_DISK_RESERVE_BYTES + content.length;
    let firstResponse: ServerResponse | undefined;
    const firstResponseStarted = deferred<void>();
    const fake = await startFakeServer((_request, response, observation) => {
      if (fakeRequestNumber(observation, 1)) {
        response.writeHead(200, { "content-length": String(content.length) });
        response.write(prefix);
        firstResponse = response;
        firstResponseStarted.resolve();
        return;
      }

      sendRangeResponseFromObservation(observation, response, content);
    });
    const model = artifactFor(fake, content);
    const service = makeService(root, { freeBytes: async () => availableBytes });

    expect(service.start(model)).toBe(true);
    await firstResponseStarted.promise;
    await waitForPartial(root, prefix.length);
    await service.pause(model);

    availableBytes = MODEL_DISK_RESERVE_BYTES + remaining - 1;
    expect(service.start(model)).toBe(true);
    const lowSpace = await waitForState(service, model, "error");
    expect(lowSpace.error).toBe("not-enough-space");
    expect(lowSpace.requiredBytes).toBe(MODEL_DISK_RESERVE_BYTES + remaining);
    expect(lowSpace.availableBytes).toBe(MODEL_DISK_RESERVE_BYTES + remaining - 1);
    expect(fake.requests).toHaveLength(1);

    availableBytes = MODEL_DISK_RESERVE_BYTES + remaining;
    expect(service.start(model)).toBe(true);
    await waitForState(service, model, "ready");
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].range).toBe(`bytes=${prefix.length}-`);
    expect(await readFile((await service.verifiedPath(model))!)).toEqual(content);
    firstResponse?.destroy();
  });

  it.each(["size", "checksum"] as const)("rejects a downloaded file with a mismatched %s", async (mismatch) => {
    const content = Buffer.from("fixture bytes must match both declared size and digest");
    const root = await makeRoot();
    const fake = await startFakeServer((_request, response) => sendFullResponse(response, content));
    const validModel = artifactFor(fake, content);
    const model: ModelArtifact = mismatch === "size"
      ? { ...validModel, bytes: content.length + 1 }
      : { ...validModel, sha256: "0".repeat(64) };
    const service = makeService(root);

    expect(service.start(model)).toBe(true);
    const failed = await waitForState(service, model, "error");

    expect(failed.error).toBe("integrity");
    expect(await service.verifiedPath(model)).toBeNull();
    expect(await findPartialPaths(root)).toEqual([]);
  });

  it("rechecks a file when forced and detects same-size changes before another load", async () => {
    const content = Buffer.from("verified fixture bytes are checked again after a change");
    const root = await makeRoot();
    const fake = await startFakeServer((_request, response) => sendFullResponse(response, content));
    const model = artifactFor(fake, content);
    const service = makeService(root);

    expect(service.start(model)).toBe(true);
    await waitForState(service, model, "ready");
    const verifiedPath = await service.verifiedPath(model);
    expect(verifiedPath).not.toBeNull();
    expect(await service.verifiedPath(model, { force: true })).toBe(verifiedPath);

    await writeFile(verifiedPath!, Buffer.alloc(content.length, 0x78));
    await utimes(verifiedPath!, 1, 1);

    expect(await service.status(model)).toEqual({ state: "unverified", bytes: content.length });
    expect(await service.verifiedPath(model)).toBeNull();
    expect(await service.status(model)).toMatchObject({ state: "error", error: "integrity" });
    expect(fake.requests).toHaveLength(1);
    expect(service.start(model)).toBe(true);
    await waitForState(service, model, "ready");
    expect(await readFile(verifiedPath!)).toEqual(content);
    expect(fake.requests).toHaveLength(2);
  });

  it("requires confirmation before removing a selected model", async () => {
    const content = Buffer.from("model removal uses only the local fixture file");
    const root = await makeRoot();
    const fake = await startFakeServer((_request, response) => sendFullResponse(response, content));
    const model = artifactFor(fake, content);
    const service = makeService(root);

    expect(service.start(model)).toBe(true);
    await waitForState(service, model, "ready");
    const verifiedPath = await service.verifiedPath(model);
    expect(verifiedPath).not.toBeNull();

    expect(await service.remove(model, { isSelected: () => true })).toBe("confirmation-required");
    expect(await readFile(verifiedPath!)).toEqual(content);
    expect(await service.remove(model, { isSelected: () => true, confirm: true })).toBe("removed");
    expect((await service.status(model)).state).toBe("missing");
    expect(await service.verifiedPath(model)).toBeNull();
  });

  it("coalesces duplicate starts and serializes deletion against starts and removals", async () => {
    const content = Buffer.from("duplicate start calls should share one local download");
    const prefix = content.subarray(0, 17);
    const root = await makeRoot();
    let heldResponse: ServerResponse | undefined;
    const responseStarted = deferred<void>();
    const fake = await startFakeServer((_request, response) => {
      response.writeHead(200, { "content-length": String(content.length) });
      response.write(prefix);
      heldResponse = response;
      responseStarted.resolve();
    });
    const model = artifactFor(fake, content);
    const otherModel: ModelArtifact = { ...model, id: "other-fixture", fileName: "other.bin" };
    const service = makeService(root);

    expect(service.start(model)).toBe(true);
    await responseStarted.promise;
    await waitForPartial(root, prefix.length);
    service.start(model);
    expect(service.start(otherModel)).toBe(false);
    const removal = service.remove(model);
    expect(service.start(model)).toBe(false);
    expect(await service.remove(model)).toBe("busy");

    expect(await removal).toBe("removed");

    expect(fake.requests).toHaveLength(1);
    expect((await service.status(model)).state).toBe("missing");
    expect(await service.verifiedPath(model)).toBeNull();
    expect(await findPartialPaths(root)).toHaveLength(0);
    heldResponse?.destroy();
  });
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "builtin-model-download-"));
  roots.push(root);
  return root;
}

function makeService(root: string, options?: ConstructorParameters<typeof ModelDownloadService>[1]): ModelDownloadService {
  return new ModelDownloadService(root, options ?? { freeBytes: async () => MODEL_DISK_RESERVE_BYTES + 100_000 });
}

function artifactFor(fake: FakeServer, content: Buffer): ModelArtifact {
  return {
    id: "fixture-model",
    fileName: "fixture.bin",
    url: `${fake.baseUrl}/fixture.bin`,
    bytes: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

async function startFakeServer(
  handler: (request: IncomingMessage, response: ServerResponse, observation: RequestObservation) => void,
): Promise<FakeServer> {
  const requests: RequestObservation[] = [];
  let requestCount = 0;
  const server = createServer((request, response) => {
    requestCount += 1;
    const observation = { count: requestCount, method: request.method, range: request.headers.range };
    requests.push(observation);
    handler(request, response, observation);
  });
  servers.push(server);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fixture server did not receive a TCP address.");
  if (address.port <= 3600) throw new Error("The fixture server port must be above 3600.");

  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, server };
}

function sendFullResponse(response: ServerResponse, content: Buffer): void {
  response.writeHead(200, { "content-length": String(content.length) });
  response.end(content);
}

function sendRangeResponse(request: IncomingMessage, response: ServerResponse, content: Buffer): void {
  sendRangeResponseFromObservation({ count: 0, method: request.method, range: request.headers.range }, response, content);
}

function sendRangeResponseFromObservation(
  observation: RequestObservation,
  response: ServerResponse,
  content: Buffer,
): void {
  const offset = Number(observation.range?.match(/^bytes=(\d+)-$/u)?.[1]);
  if (!Number.isInteger(offset) || offset < 0 || offset >= content.length) {
    response.writeHead(416, { "content-range": `bytes */${content.length}` });
    response.end();
    return;
  }

  const tail = content.subarray(offset);
  response.writeHead(206, {
    "content-range": `bytes ${offset}-${content.length - 1}/${content.length}`,
    "content-length": String(tail.length),
  });
  response.end(tail);
}

function fakeRequestNumber(observation: RequestObservation, expected: number): boolean {
  return observation.method === "GET" && observation.count === expected;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

async function waitForPartial(root: string, minimumBytes: number): Promise<{ path: string; data: Buffer }> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const paths = await findPartialPaths(root);
    if (paths.length > 0) {
      const data = await readFile(paths[0]);
      if (data.length >= minimumBytes) return { path: paths[0], data };
    }
    await delay(10);
  }
  throw new Error("The partial download did not reach the expected size.");
}

async function findPartialPaths(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile() && entry.name.endsWith(".part")) {
        found.push(path);
      }
    }
  };
  await visit(root);
  return found;
}

type StatusFor<State extends DownloadStatus["state"]> = State extends "error"
  ? Extract<DownloadStatus, { state: "error" }>
  : State extends "downloading" | "checking"
    ? Extract<DownloadStatus, { state: "downloading" | "checking" }>
    : Extract<DownloadStatus, { state: "missing" | "paused" | "unverified" | "ready" | "unavailable" }>;

async function waitForState<State extends DownloadStatus["state"]>(
  service: ModelDownloadService,
  model: ModelArtifact,
  expected: State,
): Promise<StatusFor<State>> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const status = await service.status(model);
    if (status.state === expected) return status as StatusFor<State>;
    await delay(10);
  }
  throw new Error(`The download did not reach ${expected}.`);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
