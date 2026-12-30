import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_MODELS } from "@/server/models/builtin/catalog";
import { launchBuiltinProcess, type BuiltinConnection } from "@/server/models/builtin/process";
import { BuiltinModelServer } from "@/server/models/builtin/server";

const [qwen, gemma] = BUILTIN_MODELS;

function fixture() {
  const children: Array<{ die(): void; stop: ReturnType<typeof vi.fn>; signal: AbortSignal }> = [];
  const verifiedPath = vi.fn(async () => "/verified.gguf" as string | null);
  const healthy = vi.fn<(connection: BuiltinConnection, signal: AbortSignal) => Promise<boolean>>(async () => true);
  const launch = vi.fn(() => {
    const controller = new AbortController();
    const { promise: exited, resolve } = Promise.withResolvers<void>();
    const { signal } = controller;
    function die() {
      controller.abort();
      resolve();
    }
    const stop = vi.fn(async () => die());
    children.push({ die, stop, signal });
    return {
      connection: Promise.resolve({
        baseUrl: "http://127.0.0.1:45000/v1", apiKey: String(children.length), signal,
      }),
      stop, exited,
    };
  });
  const server = new BuiltinModelServer({
    launch, verifiedPath, healthy, healthIntervalMs: 10_000, startupTimeoutMs: 1_000,
    now: () => Date.now(),
  });
  const call = () => server.use(qwen, async ({ apiKey }) => apiKey);
  return { server, children, launch, verifiedPath, healthy, call };
}

afterEach(() => vi.useRealTimers());

describe("owned built-in model process", () => {
  it.skipIf(process.platform === "win32")("settles stop when the watcher has reaped its actual child", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gloss-builtin-process-"));
    const binary = join(directory, "fixture-server");
    await writeFile(binary, "#!/bin/sh\nprintf 'listening on http://127.0.0.1:45000\\n'\nexec /bin/sleep 60\n", {
      mode: 0o700,
    });
    const watcher = launchBuiltinProcess(binary, join(directory, "models", "fixture.gguf"), qwen.id);
    try {
      const connection = await watcher.connection;
      expect(connection.baseUrl).toBe("http://127.0.0.1:45000/v1");
      await watcher.stop();
      expect(connection.signal.aborted).toBe(true);
    } finally {
      await watcher.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("shares one verified load across concurrent checks and switches only when idle", async () => {
    const { server, children, verifiedPath, call } = fixture();
    const hold = Promise.withResolvers<void>();
    const running = server.use(qwen, () => hold.promise);
    await expect(Promise.all([call(), call()])).resolves.toEqual(["1", "1"]);
    expect(verifiedPath).toHaveBeenCalledTimes(1);
    await expect(server.use(gemma, async () => {})).rejects.toMatchObject({ reason: "busy" });
    hold.resolve();
    await running;
    await expect(server.use(gemma, async ({ apiKey }) => apiKey)).resolves.toBe("2");
    expect(children[0].stop).toHaveBeenCalledOnce();
    await server.stop(gemma.id);
  });

  it("stops and invalidates a pending load before model deletion can finish", async () => {
    const { server, verifiedPath, launch, call } = fixture();
    const verify = Promise.withResolvers<string>();
    verifiedPath.mockReturnValueOnce(verify.promise);
    const pending = expect(call()).rejects.toMatchObject({ reason: "failed" });
    await vi.waitFor(() => expect(verifiedPath).toHaveBeenCalledOnce());
    const stop = server.stop(qwen.id);
    await Promise.resolve();
    verify.resolve("/verified.gguf");
    await Promise.all([stop, pending]);
    expect(launch).not.toHaveBeenCalled();
  });

  it("does not launch an unverified model and forces a fresh digest after a load failure", async () => {
    vi.useFakeTimers();
    const { call, verifiedPath, launch, healthy, children } = fixture();
    verifiedPath.mockResolvedValueOnce(null);
    await expect(call()).rejects.toMatchObject({ reason: "missing" });
    expect(launch).not.toHaveBeenCalled();

    healthy.mockResolvedValue(false);
    verifiedPath.mockResolvedValueOnce("/verified.gguf").mockResolvedValueOnce(null);
    const result = expect(call()).rejects.toMatchObject({ reason: "missing" });
    await vi.advanceTimersByTimeAsync(1_100);
    await result;
    expect(children[0].stop).toHaveBeenCalledOnce();
    expect(verifiedPath).toHaveBeenLastCalledWith(qwen, { force: true });
    expect(launch).toHaveBeenCalledOnce();
  });

  it("restarts after each of two crashes, then requires an explicit retry", async () => {
    const { server, call, children, launch } = fixture();
    expect(await call()).toBe("1");
    const baseUrl = "http://127.0.0.1:45000/v1";
    expect(server.owns(qwen.id, baseUrl, "1")).toBe(true);
    expect(server.owns(gemma.id, baseUrl, "1")).toBe(false);
    expect(server.owns(qwen.id, "http://127.0.0.1:45001/v1", "1")).toBe(false);
    children[0].die();
    expect(server.owns(qwen.id, baseUrl, "1")).toBe(false);
    expect(await call()).toBe("2");
    expect(server.owns(qwen.id, baseUrl, "1")).toBe(false);
    expect(server.owns(qwen.id, baseUrl, "2")).toBe(true);
    children[1].die();
    expect(await call()).toBe("3");
    children[2].die();
    await expect(call()).rejects.toMatchObject({ reason: "failed" });
    expect(launch).toHaveBeenCalledTimes(3);
    await server.retry(qwen);
    expect(await call()).toBe("4");
    await server.stop(qwen.id);
  });

  it("lets in-flight inference finish and restarts after four idle health misses", async () => {
    vi.useFakeTimers();
    const { server, call, launch, children, healthy } = fixture();
    expect(await call()).toBe("1");
    healthy.mockImplementation(async ({ signal }: { signal: AbortSignal }) => signal !== children[0].signal);
    const hold = Promise.withResolvers<void>();
    const running = server.use(qwen, () => hold.promise);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(children[0].stop).not.toHaveBeenCalled();
    hold.resolve();
    await running;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(children[0].stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(children[0].stop).toHaveBeenCalledOnce();
    expect(launch).toHaveBeenCalledTimes(2);
    await server.stop(qwen.id);
  });

  it("clears the restart count after ten healthy minutes", async () => {
    vi.useFakeTimers();
    const { server, call, children } = fixture();
    expect(await call()).toBe("1");
    children[0].die();
    expect(await call()).toBe("2");
    children[1].die();
    expect(await call()).toBe("3");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    children[2].die();
    expect(await call()).toBe("4");
    await server.stop(qwen.id);
  });
});
