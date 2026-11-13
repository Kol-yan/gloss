import { spawn } from "node:child_process";
import { cp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Readable } from "node:stream";
import {
  buildRunExitCode,
  classifyMemorySample,
  MEMORY_SAMPLE_MS,
  NODE_HEAP_LIMIT_MB,
  parseProcessGroupRssKb,
  PROCESS_GROUP_RSS_LIMIT_GIB,
  serverRunExitCode,
  type ProcessExitStatus,
  type ProcessTerminationCause,
} from "./local-memory";

const HOST = "127.0.0.1";
const PORT = 4173;
const LOCAL_URL = `http://${HOST}:${PORT}`;
const STOP_GRACE_MS = 1500;

const ROOT = process.cwd();
const NEXT_BIN = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
const STANDALONE = path.join(ROOT, ".next", "standalone");
const STANDALONE_SERVER = path.join(STANDALONE, "server.js");
const DEFAULT_DATABASE_PATH = path.join(ROOT, "data", "glossy.db");

/**
 * The standalone server chdirs into `.next/standalone`, so a relative SQLite
 * path would otherwise land inside build output and be lost on the next build.
 * Keep the pre-standalone meaning: paths are relative to the repository root.
 */
function databasePath(): string {
  const configured = process.env.GLOSSY_DATABASE_PATH?.trim();
  return configured ? path.resolve(ROOT, configured) : DEFAULT_DATABASE_PATH;
}

function redactInvitePaths(line: string): string {
  return line.replace(/(\/join\/)[A-Za-z0-9_-]{43}/g, "$1[redacted]");
}

function forwardRedacted(source: Readable | null, destination: NodeJS.WriteStream): void {
  if (!source) return;
  let pending = "";
  source.setEncoding("utf8");
  source.on("data", (chunk: string) => {
    pending += chunk;
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      destination.write(redactInvitePaths(pending.slice(0, newline + 1)));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  });
  source.on("end", () => {
    if (pending) destination.write(redactInvitePaths(pending));
  });
}

/**
 * The sample must not share the terminal's foreground process group: Ctrl+C
 * would kill `ps` too and the watchdog would mistake that for its own failure.
 * Keeping the sampler asynchronous also lets the signal handler run while the
 * sample is in flight.
 */
function processGroupRssKb(groupId: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const ps = spawn("ps", ["-A", "-o", "pgid=,rss="], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: process.platform !== "win32",
    });
    let output = "";
    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    ps.once("error", reject);
    ps.once("close", (code) => {
      if (code !== 0) {
        reject(new Error("Could not read the local build or server memory usage."));
        return;
      }
      resolve(parseProcessGroupRssKb(output, groupId));
    });
  });
}

async function assertPortIsFree(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        reject(new Error(`Port ${PORT} is already in use. Stop its server before starting gloss.`));
      } else {
        reject(error);
      }
    });
    probe.listen(PORT, HOST, () => {
      probe.close((error) => (error ? reject(error) : resolve()));
    });
  });
}

/**
 * The build and the standalone server each start their own process group, so
 * Ctrl+C and SIGTERM reach every child they spawn (next workers, npm) and no
 * orphan keeps the port or the CPU.
 */
export function runProcess(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<ProcessExitStatus> {
  const child = spawn(command, args, {
    cwd: ROOT,
    env,
    stdio: ["inherit", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  forwardRedacted(child.stdout, process.stdout);
  forwardRedacted(child.stderr, process.stderr);

  let terminationCause: ProcessTerminationCause | undefined;
  let terminationSent = false;
  let killTimer: NodeJS.Timeout | undefined;
  const forwardSignal = (signal: NodeJS.Signals) => {
    if (terminationSent || child.exitCode !== null || child.signalCode !== null) return;
    terminationSent = true;
    try {
      if (process.platform !== "win32" && child.pid) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    if (signal !== "SIGKILL") {
      killTimer = setTimeout(() => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            console.error("Could not force-stop the local build or server process.");
          }
        }
      }, STOP_GRACE_MS);
      killTimer.unref();
    }
  };
  const forceStop = () => {
    if (terminationSent || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    terminationSent = true;
    try {
      if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        console.error("Could not force-stop the local build or server process.");
      }
    }
  };
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  for (const signal of signals) process.on(signal, forwardSignal);
  let sampling = false;
  const memoryMonitor = setInterval(() => {
    if (sampling || terminationSent || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    sampling = true;
    const sample = processGroupRssKb(child.pid).then(
      (rssKb) => classifyMemorySample({ rssKb }, terminationSent),
      () => classifyMemorySample({ failed: true }, terminationSent),
    );
    void sample.then((action) => {
      sampling = false;
      if (action === "none" || terminationSent || child.exitCode !== null || child.signalCode !== null) return;
      if (action === "memory-limit") {
        terminationCause = "memory-limit";
        console.error(`Local build or server reached the ${PROCESS_GROUP_RSS_LIMIT_GIB} GiB process-group RSS limit; stopping it.`);
      } else {
        terminationCause = "monitor-error";
        console.error("Memory monitoring failed; stopping the local build or server.");
      }
      forceStop();
    });
  }, MEMORY_SAMPLE_MS);

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearInterval(memoryMonitor);
      if (killTimer) clearTimeout(killTimer);
      for (const signal of signals) process.off(signal, forwardSignal);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("exit", (code, signal) => {
      cleanup();
      resolve({ code, signal, terminationCause });
    });
  });
}

export async function runBuildThenServer(
  runBuild: () => Promise<ProcessExitStatus>,
  prepareServer: () => Promise<void>,
  runServer: () => Promise<ProcessExitStatus>,
): Promise<number> {
  const buildExitCode = buildRunExitCode(await runBuild());
  if (buildExitCode !== 0) return buildExitCode;
  await prepareServer();
  return serverRunExitCode(await runServer());
}

function buildEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Next derives the static-generation pool from CIRCLE_NODE_TOTAL - 1.
    // A value of two keeps that pool at one worker on every machine.
    CIRCLE_NODE_TOTAL: "2",
    NEXT_TELEMETRY_DISABLED: "1",
    GLOSSY_PUBLIC_URL: LOCAL_URL,
    GLOSSY_DATABASE_PATH: databasePath(),
  };
}

function serverEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    HOSTNAME: HOST,
    PORT: String(PORT),
    GLOSSY_PUBLIC_URL: LOCAL_URL,
    GLOSSY_DATABASE_PATH: databasePath(),
  };
}

/**
 * `output: "standalone"` omits static assets on purpose: Next expects a CDN
 * to serve them. Locally we copy them into the standalone folder so its own
 * server.js serves the app without the full source tree or node_modules.
 */
async function prepareStandalone(): Promise<void> {
  await rm(path.join(STANDALONE, "public"), { recursive: true, force: true });
  await rm(path.join(STANDALONE, ".next", "static"), { recursive: true, force: true });
  await cp(path.join(ROOT, "public"), path.join(STANDALONE, "public"), { recursive: true });
  await cp(path.join(ROOT, ".next", "static"), path.join(STANDALONE, ".next", "static"), {
    recursive: true,
  });
}

async function main(): Promise<void> {
  if (process.platform === "win32") {
    throw new Error("The memory-limited local start command requires a POSIX host such as macOS.");
  }
  process.env.GLOSSY_PUBLIC_URL = LOCAL_URL;
  await assertPortIsFree();
  console.log(`Building gloss for ${LOCAL_URL}; a watchdog stops its process group at ${PROCESS_GROUP_RSS_LIMIT_GIB} GiB RSS.`);
  process.exitCode = await runBuildThenServer(
    () => runProcess(process.execPath, [`--max-old-space-size=${NODE_HEAP_LIMIT_MB}`, NEXT_BIN, "build"], buildEnv()),
    prepareStandalone,
    async () => {
      // The build may take long enough for another process to take the port.
      await assertPortIsFree();
      console.log(`Starting gloss on ${LOCAL_URL}; a watchdog stops its process group at ${PROCESS_GROUP_RSS_LIMIT_GIB} GiB RSS. Press Ctrl+C to stop.`);
      return runProcess(process.execPath, [`--max-old-space-size=${NODE_HEAP_LIMIT_MB}`, STANDALONE_SERVER], serverEnv());
    },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Could not start gloss locally.");
    process.exitCode = 1;
  });
}
