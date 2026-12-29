import { describe, expect, it } from "vitest";
import { correctedText } from "@/shared/suggestions/sentence-groups";
import { resolveCorrections } from "@/server/proofread/edits";
import { localCorrection } from "@/server/proofread/local-correction";
import cases from "../fixtures/local-proofread-false-suggestions.json";

describe("the local model's plain answer", () => {
  it.each(cases)("$case", ({ text, answer, expected }) => {
    const correction = localCorrection(text, answer);
    const fixes = resolveCorrections([{ text, start: 0, end: text.length, index: 0 }], correction ? [correction] : []);
    expect(correctedText(text, 0, fixes)).toBe(expected);
    for (const fix of fixes) expect(text.slice(fix.start, fix.end)).toBe(fix.original);
  });
});
