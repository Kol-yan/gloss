import { describe, expect, it, vi } from "vitest";
import { splitSentences } from "@/lib/text";
import { mockProviderFetch } from "@/server/models/mock-provider";
import { buildProofreadMessages, proofreadSystemPrompt } from "@/server/proofread/prompt";
import { parseProofreadOutput } from "@/server/proofread/schema";
import { resolveProofread } from "@/server/proofread/edits";
import { buildDetectMessages } from "@/server/detect/prompt";
import { parseDetectOutput } from "@/server/detect/schema";
import { PROOFREAD_JSON_SCHEMA } from "@/server/proofread/schema";
import { DETECT_JSON_SCHEMA } from "@/server/detect/schema";

const ORIGINAL = [
  "She go to work yesterday and buyed a apple.",
  "I want to explain you the situation.",
  "Their is many reasons why we should of left earlier.",
].join(" ");

const EXPECTED = [
  "She went to work yesterday and bought an apple.",
  "I want to explain the situation to you.",
  "There are many reasons why we should have left earlier.",
];

function chatBody(messages: { role: string; content: string }[], schemaName: string) {
  return JSON.stringify({
    model: "muse-spark-1.3",
    messages,
    response_format: { type: "json_schema", json_schema: { name: schemaName } },
  });
}

async function mockAnswer(messages: { role: string; content: string }[], schemaName: string) {
  const response = await mockProviderFetch("https://mock.invalid/v1/chat/completions", {
    method: "POST",
    body: chatBody(messages, schemaName),
  });
  expect(response.status).toBe(200);
  const json = await response.json();
  return String(json.choices[0].message.content);
}

function applyAll(text: string, start: number, suggestions: { start: number; end: number; original: string; replacement: string }[]) {
  const rel = suggestions
    .map((s) => ({ ...s, start: s.start - start, end: s.end - start }))
    .sort((a, b) => b.start - a.start);
  let out = text;
  for (const s of rel) {
    expect(out.slice(s.start, s.end)).toBe(s.original);
    out = out.slice(0, s.start) + s.replacement + out.slice(s.end);
  }
  return out;
}

describe("mock proofread of a sentence", () => {
  it("corrects all three sentences end to end through the real mock", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sentences = splitSentences(ORIGINAL);
    expect(sentences).toHaveLength(3);

    const content = await mockAnswer(buildProofreadMessages(sentences, "check"), PROOFREAD_JSON_SCHEMA.name);
    const output = parseProofreadOutput(content);
    expect(output).not.toBeNull();
    expect(output!.corrections).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(output!.corrections[i]!.sentence_index).toBe(i);
      expect(output!.corrections[i]!.corrected).toBe(EXPECTED[i]);
    }

    const suggestions = resolveProofread(sentences, output!, "check");
    const errors = suggestions.filter((s) => s.category === "error");
    expect(errors.length).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) {
      const per = errors.filter(
        (s) => s.start >= sentences[i]!.start && s.start < sentences[i]!.end,
      );
      expect(per.length).toBeGreaterThan(0);
      expect(applyAll(sentences[i]!.text, sentences[i]!.start, per)).toBe(EXPECTED[i]);
    }
  });

  it("flags the sentences in detect", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sentences = splitSentences(ORIGINAL);
    const content = await mockAnswer(
      buildDetectMessages(sentences.map((s) => ({ text: s.text, localRanges: [] }))),
      DETECT_JSON_SCHEMA.name,
    );
    const decisions = parseDetectOutput(content, 3);
    expect(decisions).not.toBeNull();
    for (const d of decisions!) expect(d.needs_correction).toBeGreaterThan(0.5);
  });

  it("returns no improvements in verify mode", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sentences = splitSentences(ORIGINAL);
    expect(proofreadSystemPrompt("verify")).toContain('"rewrites" and "improvements" must always be empty lists');
    const content = await mockAnswer(buildProofreadMessages(sentences, "verify"), PROOFREAD_JSON_SCHEMA.name);
    const output = parseProofreadOutput(content);
    expect(output).not.toBeNull();
    expect(output!.improvements).toEqual([]);
  });
});
