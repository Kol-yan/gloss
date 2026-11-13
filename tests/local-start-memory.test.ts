import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runBuildThenServer } from "../scripts/start-local";
import {
  buildRunExitCode,
  classifyMemorySample,
  isProcessGroupAtMemoryLimit,
  parseProcessGroupRssKb,
  PROCESS_GROUP_RSS_LIMIT_KB,
  serverRunExitCode,
  SIGINT_EXIT_CODE,
} from "../scripts/local-memory";

describe("local start memory watchdog", () => {
  it("adds RSS for every process in the watched process group", () => {
    const output = "120 100\n121 900\n120 250\n122 40\n";
    expect(parseProcessGroupRssKb(output, 120)).toBe(350);
  });

  it("ignores malformed process rows", () => {
    expect(parseProcessGroupRssKb("bad row\n120 10\n120 -\n", 120)).toBe(10);
  });

  it("trips at the 4 GiB process-group RSS ceiling", () => {
    expect(isProcessGroupAtMemoryLimit(PROCESS_GROUP_RSS_LIMIT_KB - 1)).toBe(false);
    expect(isProcessGroupAtMemoryLimit(PROCESS_GROUP_RSS_LIMIT_KB)).toBe(true);
    expect(isProcessGroupAtMemoryLimit(PROCESS_GROUP_RSS_LIMIT_KB + 1)).toBe(true);
  });

  it("keeps running below the ceiling and stops at it", () => {
    expect(classifyMemorySample({ rssKb: PROCESS_GROUP_RSS_LIMIT_KB - 1 }, false)).toBe("none");
    expect(classifyMemorySample({ rssKb: PROCESS_GROUP_RSS_LIMIT_KB }, false)).toBe("memory-limit");
  });

  it("still treats a real sampling failure as a watchdog error", () => {
    expect(classifyMemorySample({ failed: true }, false)).toBe("monitor-error");
  });

  it("does not call a sample interrupted by the stop a watchdog error", () => {
    expect(classifyMemorySample({ failed: true }, true)).toBe("none");
    expect(classifyMemorySample({ rssKb: PROCESS_GROUP_RSS_LIMIT_KB }, true)).toBe("none");
  });
});

describe("local start exit handling", () => {
  it("does not prepare or start the server after an interrupted build", async () => {
    let prepared = false;
    let started = false;
    const result = await runBuildThenServer(
      async () => ({ code: null, signal: "SIGINT" }),
      async () => { prepared = true; },
      async () => { started = true; return { code: 0, signal: null }; },
    );

    expect(result).toBe(SIGINT_EXIT_CODE);
    expect(prepared).toBe(false);
    expect(started).toBe(false);
  });

  it("continues only after a build that finished normally", () => {
    expect(buildRunExitCode({ code: 0, signal: null })).toBe(0);
    expect(buildRunExitCode({ code: 1, signal: null })).toBe(1);
  });

  it("never treats an interrupted build as successful", () => {
    expect(buildRunExitCode({ code: null, signal: "SIGINT" })).toBe(SIGINT_EXIT_CODE);
    expect(buildRunExitCode({ code: null, signal: "SIGINT" })).not.toBe(0);
    expect(buildRunExitCode({ code: null, signal: "SIGTERM" })).not.toBe(0);
  });

  it("keeps a build stopped by the watchdog an error", () => {
    expect(buildRunExitCode({ code: null, signal: "SIGKILL", terminationCause: "memory-limit" })).toBe(1);
    expect(buildRunExitCode({ code: null, signal: "SIGKILL", terminationCause: "monitor-error" })).toBe(1);
  });

  it("finishes a normally stopped server with code 0", () => {
    expect(serverRunExitCode({ code: null, signal: "SIGINT" })).toBe(0);
    expect(serverRunExitCode({ code: null, signal: "SIGTERM" })).toBe(0);
    expect(serverRunExitCode({ code: 0, signal: null })).toBe(0);
  });

  it("keeps a real watchdog stop of the server an error", () => {
    expect(serverRunExitCode({ code: null, signal: "SIGKILL", terminationCause: "monitor-error" })).toBe(1);
    expect(serverRunExitCode({ code: null, signal: "SIGKILL", terminationCause: "memory-limit" })).toBe(1);
    expect(serverRunExitCode({ code: 1, signal: null })).toBe(1);
    expect(serverRunExitCode({ code: null, signal: "SIGKILL" })).toBe(1);
  });
});

const START_LOCAL_URL = new URL("../scripts/start-local.ts", import.meta.url).href;
const MOCK_CHILD = "console.log('MOCK_SERVER_READY:' + process.pid); setInterval(() => {}, 1000);";

function launchStartLocalHarness(source: string, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const waitForReady = () => new Promise<void>((resolve, reject) => {
    if (stdout.includes("MOCK_SERVER_READY")) return resolve();
    const timeout = setTimeout(() => reject(new Error("Mock process did not start.")), 15_000);
    child.stdout.on("data", () => {
      if (!stdout.includes("MOCK_SERVER_READY")) return;
      clearTimeout(timeout);
      resolve();
    });
    child.once("exit", () => {
      if (!stdout.includes("MOCK_SERVER_READY")) {
        clearTimeout(timeout);
        reject(new Error("Mock runner exited before its child was ready."));
      }
    });
  });
  return { child, exit, waitForReady, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

function stopStartLocalHarness(harness: ReturnType<typeof launchStartLocalHarness>): void {
  if (harness.child.exitCode === null && harness.child.signalCode === null) harness.child.kill("SIGKILL");
  const mockPid = Number(harness.stdout.match(/MOCK_SERVER_READY:(\d+)/)?.[1]);
  if (!Number.isInteger(mockPid)) return;
  try { process.kill(-mockPid, "SIGKILL"); } catch { /* The mock process group has already exited. */ }
}

describe("local start process signals", () => {
  it("stops a mock server cleanly on Ctrl+C without a monitor error", async () => {
    const source = `
      const { runProcess } = await import(${JSON.stringify(START_LOCAL_URL)});
      const { serverRunExitCode } = await import(${JSON.stringify(new URL("../scripts/local-memory.ts", import.meta.url).href)});
      const status = await runProcess(process.execPath, ["-e", ${JSON.stringify(MOCK_CHILD)}], process.env);
      process.exitCode = serverRunExitCode(status);
    `;
    const harness = launchStartLocalHarness(source);
    try {
      await harness.waitForReady();
      process.kill(harness.child.pid!, "SIGINT");
      const result = await harness.exit;
      expect(result).toEqual({ code: 0, signal: null });
      expect(harness.stderr).not.toContain("Memory monitoring failed");
    } finally {
      stopStartLocalHarness(harness);
    }
  }, 20_000);

  it("stops a mock server with an error when a real memory sample fails", async () => {
    const binDir = await mkdtemp(path.join(os.tmpdir(), "gloss-local-start-bin-"));
    const fakePs = path.join(binDir, "ps");
    try {
      await writeFile(fakePs, "#!/bin/sh\nexit 1\n", "utf8");
      await chmod(fakePs, 0o755);
      const source = `
        const { runProcess } = await import(${JSON.stringify(START_LOCAL_URL)});
        const { serverRunExitCode } = await import(${JSON.stringify(new URL("../scripts/local-memory.ts", import.meta.url).href)});
        const status = await runProcess(process.execPath, ["-e", ${JSON.stringify(MOCK_CHILD)}], process.env);
        process.exitCode = serverRunExitCode(status);
      `;
      const harness = launchStartLocalHarness(source, {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      });
      try {
        const result = await harness.exit;
        expect(result).toEqual({ code: 1, signal: null });
        expect(harness.stderr).toContain("Memory monitoring failed; stopping the local build or server.");
      } finally {
        stopStartLocalHarness(harness);
      }
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  }, 20_000);
});
