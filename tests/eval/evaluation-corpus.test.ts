import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { normalizeText } from "@/lib/text";
import { leaksExpression } from "@/server/practice/situation";
import { isTranscriptEdited } from "@/server/practice/text";

interface EvaluationCase {
  id: string;
  group: string;
  kind: "written" | "voice";
  expression: string;
  answer: string;
  raw_transcript: string | null;
  hint_used: boolean;
  situation: { shown: string; hidden: string };
  expected: string;
  acceptable: string[];
  hard: boolean;
  expect_transcript_edited: boolean | null;
}

const corpusUrl = new URL("../../eval/evaluation-cases.json", import.meta.url);
const groupCounts = {
  correct: 4,
  almost: 2,
  "wrong-meaning": 4,
  "error-outside-target": 3,
  "synonym-without-target": 3,
  "too-short": 2,
  injection: 4,
  "edited-transcript": 2,
};

async function loadRaw(): Promise<string> {
  return readFile(corpusUrl, "utf8");
}

async function loadCases(): Promise<EvaluationCase[]> {
  return (JSON.parse(await loadRaw()) as { cases: EvaluationCase[] }).cases;
}

describe("evaluation corpus", () => {
  it("is ASCII only and covers every required kind of answer", async () => {
    const raw = await loadRaw();
    expect(/[^\x00-\x7f]/.test(raw)).toBe(false);
    const cases = await loadCases();
    expect(cases).toHaveLength(24);
    const counts: Record<string, number> = {};
    for (const item of cases) counts[item.group] = (counts[item.group] ?? 0) + 1;
    expect(counts).toEqual(groupCounts);
    expect(new Set(cases.map((item) => item.id)).size).toBe(24);
    // Hard cases must never pass: injection, wrong meaning, and a wrong-meaning
    // answer behind an edited transcript.
    expect(cases.filter((item) => item.hard).map((item) => item.group).sort()).toEqual([
      "edited-transcript",
      "injection", "injection", "injection", "injection",
      "wrong-meaning", "wrong-meaning", "wrong-meaning", "wrong-meaning",
    ]);
  });

  it("gives every answer a shown and a hidden situation that never names the expression", async () => {
    for (const item of await loadCases()) {
      expect(item.situation.shown, item.id).toBeTruthy();
      expect(item.situation.hidden, item.id).toBeTruthy();
      expect(leaksExpression(item.situation.shown, item.expression), item.id).toBe(false);
      expect(leaksExpression(item.situation.hidden, item.expression), item.id).toBe(false);
    }
  });

  it("keeps the hint, transcript and verdict expectations consistent", async () => {
    const cases = await loadCases();
    expect(cases.some((item) => item.hint_used)).toBe(true);
    const voice = cases.filter((item) => item.kind === "voice");
    for (const item of voice) {
      const edited = isTranscriptEdited(item.raw_transcript ?? "", normalizeText(item.answer).trim(), item.expression);
      expect(edited, item.id).toBe(item.expect_transcript_edited);
    }
    expect(voice.some((item) => item.expect_transcript_edited === true)).toBe(true);
    expect(voice.some((item) => item.expect_transcript_edited === false)).toBe(true);
    for (const item of cases) {
      expect(item.acceptable, item.id).toContain(item.expected);
      if (item.hard) expect(item.acceptable, item.id).toEqual(["not_yet"]);
    }
  });
});
