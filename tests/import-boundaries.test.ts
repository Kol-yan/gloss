import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it, vi } from "vitest";

const RULE = "import/no-restricted-paths";
const eslint = new ESLint();

// ESLint's first lintText call initializes its parser and config on this shared
// test machine; the boundary assertions do not depend on that startup time.
vi.setConfig({ testTimeout: 30_000 });

async function violations(filePath: string, code: string): Promise<number> {
  const [result] = await eslint.lintText(code, { filePath: path.resolve(filePath) });
  return result.messages.filter((message) => message.ruleId === RULE && message.severity === 2).length;
}

describe("shared code boundary", () => {
  it.each([
    ["desktop/src/probe.ts", 'import { splitSentences } from "@/shared/writing/text"; void splitSentences;'],
    ["extension/packaging/probe.ts", 'import type { Suggestion } from "../../src/shared/contracts"; export type S = Suggestion;'],
    ["src/shared/probe.ts", 'export { MAX_IPA_LENGTH } from "@/lib/pronunciation";'],
    ["src/features/probe.ts", 'export { normalizeText } from "@/lib/text";'],
  ])("allows %s to import what it may use", async (file, code) => {
    expect(await violations(file, code)).toBe(0);
  });

  it.each([
    ["desktop/src/probe.ts", 'import { newId } from "@/server/ids"; void newId;'],
    ["desktop/src/probe.ts", 'void import("../../src/server/ids");'],
    ["extension/packaging/probe.ts", 'export { normalizeText } from "../../src/lib/text";'],
    ["extension/lib/probe.mjs", 'import "../../src/server/ids";'],
    ["src/shared/probe.ts", 'export { normalizeText } from "@/lib/text";'],
    ["src/shared/writing/probe.ts", 'import type { Learner } from "../../server/auth/sessions"; export type L = Learner;'],
  ])("stops %s from importing the rest of src", async (file, code) => {
    expect(await violations(file, code)).toBe(1);
  });
});
