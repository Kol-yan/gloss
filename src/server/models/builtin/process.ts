import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const HOST = "127.0.0.1";
export const BUILTIN_PARALLEL_REQUESTS = 2;

// The IPC channel closes even when the engine receives SIGKILL. The watcher
// owns one ChildProcess handle and only signals that child. Its stdin is a
// one-use pipe holding the key; the server reads it as a file on macOS.
const WATCH_CHILD = String.raw`
const { execFileSync, spawn } = require("node:child_process");
const { mkdirSync, realpathSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const executable = realpathSync(process.argv[1]);
// The data directory of gloss, never the folder of the weights: that one can
// be on a disk of the person's choice.
const modelDirectory = join(process.argv[2], "engine", "builtin-model");
mkdirSync(modelDirectory, { recursive: true, mode: 0o700 });
const cwd = realpathSync(modelDirectory);

// If the watcher itself was killed, the next watcher can reap its orphan.
// Require the private working directory, the exact executable and no parent.
function inspect(program, args) {
  try {
    return execFileSync(program, args, {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}
for (const row of inspect("/bin/ps", ["-axww", "-o", "pid=,ppid=,comm="]).split("\n")) {
  const match = /^\s*(\d+)\s+1\s+(.+)$/.exec(row);
  if (!match || match[2] !== executable) continue;
  const pid = match[1];
  const location = inspect("/usr/sbin/lsof", ["-a", "-d", "cwd", "-Fn", "-p", pid]);
  const identity = /^1\s+(.+)$/.exec(inspect("/bin/ps", ["-p", pid, "-o", "ppid=,comm="]).trim());
  if (location.split("\n").includes("n" + cwd) && identity?.[1] === executable) {
    try { process.kill(Number(pid), "SIGKILL"); } catch {}
  }
}
if (process.argv[3] === "--reap") process.exit(0);

const child = spawn(executable, process.argv.slice(3), {
  cwd, env: {}, stdio: [0, "pipe", "pipe"],
});
let timer;
function stop() {
  if (timer) return;
  child.kill("SIGTERM");
  timer = setTimeout(() => child.kill("SIGKILL"), 1000);
}
process.once("disconnect", stop);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
if (!process.connected) stop();
function finished() {
  clearTimeout(timer);
  if (process.connected) process.disconnect();
}
child.once("error", finished);
child.once("close", finished);

// The pinned build announces the kernel-assigned port once. The numeric port
// is the only piece of server output that leaves this process.
const outputs = [child.stdout, child.stderr];
const readers = outputs.map(input => createInterface({ input }));
for (const reader of readers) {
  reader.on("line", line => {
    const match = /(?:^| )listening on http:\/\/127\.0\.0\.1:(\d+)\s*$/.exec(line);
    if (!match) return;
    if (process.connected) process.send(Number(match[1]), () => {});
    for (const stream of readers) stream.close();
    for (const stream of outputs) stream.resume();
  });
}
`;

export interface BuiltinConnection {
  baseUrl: string;
  apiKey: string;
  signal: AbortSignal;
}

export interface BuiltinProcess {
  connection: Promise<BuiltinConnection>;
  exited: Promise<void>;
  stop(): Promise<void>;
}

export function launchBuiltinProcess(
  executable: string, weights: string, id: string, dataDirectory: string,
): BuiltinProcess {
  const apiKey = randomBytes(32).toString("hex");
  const lifetime = new AbortController();
  const watcher = ["-e", WATCH_CHILD, "--", executable, dataDirectory];
  const env = { NODE_ENV: "production" as const };
  const child = spawn(process.execPath, [
    ...watcher,
    "--host", HOST, "--port", "0", "--api-key-file", "/dev/fd/0",
    "--no-ui", "--no-slots", "--offline", "--log-colors", "off", "--log-verbosity", "3",
    "--model", weights, "--alias", id, "--ctx-size", "8192",
    "--parallel", String(BUILTIN_PARALLEL_REQUESTS), "--n-gpu-layers", "all", "--reasoning", "off",
  ], { env, stdio: ["pipe", "ignore", "ignore", "ipc"] });
  // An idle watcher must not stop the engine from exiting on its own.
  child.unref();
  child.channel?.unref();
  const exited = new Promise<void>((done) => {
    const finished = () => {
      lifetime.abort();
      done();
    };
    child.once("exit", (_code, signal) => {
      lifetime.abort();
      if (!signal) {
        finished();
        return;
      }
      const reaper = spawn(process.execPath, [...watcher, "--reap"], { env, stdio: "ignore" });
      reaper.once("exit", finished);
      reaper.once("error", finished);
    });
    child.once("error", finished);
  });
  const connection = new Promise<BuiltinConnection>((accept, reject) => {
    const closed = () => reject(new Error("The built-in model process exited."));
    lifetime.signal.addEventListener("abort", closed, { once: true });
    child.on("message", (port) => {
      if (typeof port !== "number" || !Number.isInteger(port) || port < 3601 || port > 65535) return;
      lifetime.signal.removeEventListener("abort", closed);
      accept({ baseUrl: `http://${HOST}:${port}/v1`, apiKey, signal: lifetime.signal });
    });
  });
  child.stdin?.on("error", () => lifetime.abort());
  child.stdin?.end(`${apiKey}\n`);
  return {
    connection,
    exited,
    stop() {
      lifetime.abort();
      // A caller deleting weights waits until the server has closed them.
      child.ref();
      if (child.connected) child.disconnect();
      return exited;
    },
  };
}
