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
