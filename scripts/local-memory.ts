export const PROCESS_GROUP_RSS_LIMIT_GIB = 4;
export const PROCESS_GROUP_RSS_LIMIT_KB = PROCESS_GROUP_RSS_LIMIT_GIB * 1024 * 1024;
export const MEMORY_SAMPLE_MS = 100;
export const NODE_HEAP_LIMIT_MB = 3072;

export function parseProcessGroupRssKb(psOutput: string, groupId: number): number {
  let total = 0;
  for (const line of psOutput.split(/\r?\n/)) {
    const [pidGroup, rssKb] = line.trim().split(/\s+/).map(Number);
    if (pidGroup === groupId && Number.isFinite(rssKb)) total += rssKb;
  }
  return total;
}

export function isProcessGroupAtMemoryLimit(rssKb: number): boolean {
  return rssKb >= PROCESS_GROUP_RSS_LIMIT_KB;
}

export const SIGINT_EXIT_CODE = 130;

export type ProcessTerminationCause = "memory-limit" | "monitor-error";

export type ProcessExitStatus = {
  code: number | null;
  signal: NodeJS.Signals | null;
  terminationCause?: ProcessTerminationCause;
};

/**
 * A build is only successful when it exits normally with code 0. Any signal,
 * including the Ctrl+C forwarded from the terminal, stops the whole start
 * command and must never let the server step run.
 */
export function buildRunExitCode(exit: ProcessExitStatus): number {
  if (exit.terminationCause) return 1;
  if (exit.signal) return exit.signal === "SIGINT" ? SIGINT_EXIT_CODE : 1;
  return exit.code ?? 1;
}

/**
 * Ctrl+C and SIGTERM are the normal way to stop a running server, so they are
 * a clean exit. A watchdog cause is always fatal.
 */
export function serverRunExitCode(exit: ProcessExitStatus): number {
  if (exit.terminationCause) return 1;
  if (exit.signal === "SIGINT" || exit.signal === "SIGTERM") return 0;
  if (exit.signal) return 1;
  return exit.code ?? 1;
}

export type MemorySample = { rssKb: number } | { failed: true };

export type MemorySampleAction = "none" | "memory-limit" | "monitor-error";

/**
 * A sample that fails while the process group is already being stopped is the
 * sampler losing its `ps` child to the same Ctrl+C, not a watchdog failure.
 */
export function classifyMemorySample(sample: MemorySample, stopping: boolean): MemorySampleAction {
  if (stopping) return "none";
  if ("failed" in sample) return "monitor-error";
  return isProcessGroupAtMemoryLimit(sample.rssKb) ? "memory-limit" : "none";
}
