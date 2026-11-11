import { describe, expect, it } from "vitest";
import {
  isProcessGroupAtMemoryLimit,
  parseProcessGroupRssKb,
  PROCESS_GROUP_RSS_LIMIT_KB,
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
});
