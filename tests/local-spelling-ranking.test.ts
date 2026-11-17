import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectLints, createLinter } from "@/shared/writing/harper-lint";
import { mapLints } from "@/shared/writing/local-lint";
import { normalizeText } from "@/shared/writing/text";
import { LOCAL_SPELLING_CASES, LOCAL_SPELLING_KINDS } from "./fixtures/local-spelling-cases";
import { createHarperChecker } from "../extension/packaging/harper-checker";

const CHAT_ABBREVIATIONS = ["msg", "pls", "thx", "u", "w", "idk", "btw", "imo", "fyi", "tbh", "brb", "asap", "np", "ty"];
const OWNER_SAMPLE = "I'm writing somthing _ wrd wrongly wrtten w mstakes";

let linter: Awaited<ReturnType<typeof createLinter>>;

beforeAll(async () => {
  const { binaryInlined } = await import("harper.js/binaryInlined");
  linter = await createLinter(binaryInlined);
}, 60_000);

afterAll(async () => {
  await linter.dispose();
});

async function check(text: string, dictionaryWords: readonly string[] = []) {
  const normalized = normalizeText(text);
  const raw = await collectLints(linter, normalized);
  return { text: normalized, raw, suggestions: mapLints(normalized, raw, dictionaryWords) };
}

describe("local spelling ranking", () => {
  it("keeps a balanced, unique typo set with twenty examples per kind", () => {
    const counts = new Map(LOCAL_SPELLING_KINDS.map((kind) => [kind, 0]));
    const typos = new Set<string>();
    const corrections = new Set<string>();

    for (const entry of LOCAL_SPELLING_CASES) {
      counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
      expect(typos.has(entry.typo)).toBe(false);
      expect(corrections.has(entry.correction)).toBe(false);
      expect(entry.typo).not.toBe(entry.correction);
      typos.add(entry.typo);
      corrections.add(entry.correction);
    }

    expect(LOCAL_SPELLING_CASES).toHaveLength(160);
    expect([...counts.values()]).toEqual(Array(8).fill(20));
  });

  it("puts the intended correction first in at least 90% and in the shown list in at least 98%", async () => {
    const totals = new Map(LOCAL_SPELLING_KINDS.map((kind) => [kind, { first: 0, shown: 0, total: 0 }]));
    const misses: string[] = [];
    let firstCount = 0;
    let shownCount = 0;

    for (const entry of LOCAL_SPELLING_CASES) {
      const { suggestions } = await check(`We talked about ${entry.typo} again.`);
      const offered = suggestions.find((suggestion) => suggestion.original.toLowerCase() === entry.typo);
      const candidates = offered?.candidates ?? [];
      const first = candidates[0]?.toLowerCase() === entry.correction;
      const shown = candidates.some((candidate) => candidate.toLowerCase() === entry.correction);
      const kindTotal = totals.get(entry.kind)!;
      kindTotal.total += 1;
      if (first) {
        firstCount += 1;
        kindTotal.first += 1;
      }
      if (shown) {
        shownCount += 1;
        kindTotal.shown += 1;
      }
      if (!first || !shown) misses.push(`${entry.kind}:${entry.typo}>${entry.correction}=${candidates.join(",")}`);

      expect(candidates.length).toBeLessThanOrEqual(3);
      expect(candidates.map((candidate) => candidate.toLowerCase())).not.toContain(entry.typo);
      expect(new Set(candidates.map((candidate) => candidate.toLowerCase())).size).toBe(candidates.length);
    }

    const byKind = Object.fromEntries([...totals].map(([kind, count]) => [kind, count]));
    expect(firstCount, `first=${firstCount}/${LOCAL_SPELLING_CASES.length}; ${JSON.stringify(byKind)}; ${misses.join(" | ")}`)
      .toBeGreaterThanOrEqual(Math.ceil(LOCAL_SPELLING_CASES.length * 0.9));
    expect(shownCount, `shown=${shownCount}/${LOCAL_SPELLING_CASES.length}; ${JSON.stringify(byKind)}; ${misses.join(" | ")}`)
      .toBeGreaterThanOrEqual(Math.ceil(LOCAL_SPELLING_CASES.length * 0.98));
  }, 120_000);

  it("puts all four corrections first in the owner's sample sentence", async () => {
    const { suggestions } = await check(OWNER_SAMPLE);
    const expected = new Map([["somthing", "something"], ["wrd", "word"], ["wrtten", "written"], ["mstakes", "mistakes"]]);

    for (const [typo, correction] of expected) {
      const offered = suggestions.find((suggestion) => suggestion.original.toLowerCase() === typo);
      expect(offered?.candidates?.[0]?.toLowerCase(), `${typo} first in the owner sample`).toBe(correction);
    }
    expect(suggestions.some((suggestion) => suggestion.original.toLowerCase() === "wrongly")).toBe(false);
  });

  it("leaves all required chat abbreviations without instant suggestions", async () => {
    for (const abbreviation of CHAT_ABBREVIATIONS) {
      const { text, suggestions } = await check(`I wrote ${abbreviation} today.`);
      const start = text.indexOf(abbreviation);
      const end = start + abbreviation.length;
      expect(suggestions.filter((suggestion) => suggestion.start < end && suggestion.end > start), abbreviation).toEqual([]);
    }
  });

  it("keeps personal dictionary words exempt from suggestions", async () => {
    const { suggestions } = await check("I wrote wrd today.", ["wrd"]);
    expect(suggestions).toEqual([]);
  });

  it("returns the same ranked suggestions from the web mapper and extension checker", async () => {
    const webResult = await check(OWNER_SAMPLE);
    const extensionChecker = createHarperChecker(async () => linter);
    const extensionResult = await extensionChecker.handle({
      type: "local-check",
      fieldId: "ranking-parity",
      text: OWNER_SAMPLE,
    });

    expect(extensionResult.ok).toBe(true);
    if (!extensionResult.ok) return;
    expect(extensionResult.suggestions).toEqual(webResult.suggestions);
  });

  it("does not invent spelling errors for accepted words or code", async () => {
    const examples = [
      "I ate an apple and an orange today.",
      "We went to a diner for dinner.",
      "We bought apples, oranges, bananas, carrots and tomatoes.",
      "The API accepts JSON and HTML.",
      "Use `apple` and `orange` in the example.",
      "const apple = orange;",
      "```\nconst apple = orange;\n```",
    ];

    for (const text of examples) {
      const { raw, suggestions } = await check(text);
      expect(raw.filter((lint) => lint.kind === "Spelling"), text).toEqual([]);
      expect(suggestions, text).toEqual([]);
    }
  });
});
