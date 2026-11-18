import { describe, expect, it } from "vitest";
import type { Suggestion } from "@/shared/contracts";
import { SentenceDetector } from "@/shared/writing/sentence-detect";
import { selectLocalEnglishVoice } from "@/shared/writing/voice-selection";
import { createDoc, editorReducer } from "@/shared/writing/editor-reducer";
import { nextRailTab, railIndicators, tabForSuggestion } from "@/shared/suggestions/rail-state";
import { matchExpressions, unassistedMatches } from "@/shared/suggestions/expression-matches";
import { editorReducer as webEditorReducer } from "@/features/editor/editor-reducer";
import { railIndicators as webRailIndicators } from "@/features/editor/rail-state";
import { matchExpressions as webMatchExpressions } from "@/lib/expression-matches";
import "../extension/packaging/writing-api";

type WritingApi = {
  editorReducer: typeof editorReducer;
  railIndicators: typeof railIndicators;
  nextRailTab: typeof nextRailTab;
  matchExpressions: typeof matchExpressions;
  SentenceDetector: typeof SentenceDetector;
  selectLocalEnglishVoice: typeof selectLocalEnglishVoice;
};

const local: Suggestion = {
  id: "local-1",
  source: "local",
  category: "error",
  start: 0,
  end: 4,
  original: "slow",
  replacement: "fast",
  reason: "Choose a clearer word.",
  meaningChange: false,
  meaning: null,
};

const learning: Suggestion = {
  ...local,
  id: "learning-1",
  source: "ai",
  origin: "learning",
  category: "expression",
  replacement: "bottleneck",
  meaning: "A point where progress is slowed.",
};

describe("extension shared writing API", () => {
  const api = (globalThis as typeof globalThis & { GlossWriting?: WritingApi }).GlossWriting;

  it("exposes the same rail, reducer, detector, and expression matcher implementations as web", () => {
    expect(api).toBeDefined();
    expect(api?.editorReducer).toBe(editorReducer);
    expect(api?.railIndicators).toBe(railIndicators);
    expect(api?.matchExpressions).toBe(matchExpressions);
    expect(api?.SentenceDetector).toBeDefined();
    const localVoice = { lang: "en-US", localService: true, default: true };
    expect(api?.selectLocalEnglishVoice?.([localVoice])).toBe(localVoice);
  });

  it("produces matching tabs, counts, dismissals, and assisted expression ranges", () => {
    const suggestions = [local, learning];
    const expectedCounts = { checks: 1, ai: 0, learning: 1 };
    expect(railIndicators(suggestions, 0, 0)).toEqual(expectedCounts);
    expect(webRailIndicators(suggestions, 0, 0)).toEqual(expectedCounts);
    expect(api?.railIndicators?.(suggestions, 0, 0)).toEqual(expectedCounts);
    expect([local, learning].map(tabForSuggestion)).toEqual(["checks", "learning"]);
    expect(api?.nextRailTab?.("checks", "ArrowRight")).toBe("ai");

    const initial = createDoc("slow", [local]);
    const sharedResult = editorReducer(initial, { type: "dismiss", id: local.id });
    expect(webEditorReducer(initial, { type: "dismiss", id: local.id })).toEqual(sharedResult);
    expect(api?.editorReducer?.(initial, { type: "dismiss", id: local.id })).toEqual(sharedResult);

    const expressions = [{ text: "bottleneck" }] as Parameters<typeof matchExpressions>[1];
    const matches = matchExpressions("These bottlenecks slow us.", expressions);
    expect(matches.map(({ start, end }) => [start, end])).toEqual([[6, 17]]);
    expect(webMatchExpressions("These bottlenecks slow us.", expressions)).toEqual(matches);
    expect(api?.matchExpressions?.("These bottlenecks slow us.", expressions)).toEqual(matches);
    expect(unassistedMatches("bottlenecks slow", expressions, [{ start: 0, end: 12 }])).toEqual([]);
  });

  it("matches a learned word when the learner writes its common -ly form", () => {
    const learned = [{ text: "reluctant" }] as Parameters<typeof matchExpressions>[1];
    const text = "She acted reluctantly.";
    expect(unassistedMatches(text, learned, []).map((match) => text.slice(match.start, match.end)))
      .toEqual(["reluctantly"]);
    expect(matchExpressions("She acted unreluctantly.", learned)).toHaveLength(0);
    expect(matchExpressions("She could hardly see.", [{ text: "hard" }] as Parameters<typeof matchExpressions>[1]))
      .toHaveLength(0);
    expect(matchExpressions("We barely noticed.", [{ text: "bare" }] as Parameters<typeof matchExpressions>[1]))
      .toHaveLength(0);
    expect(matchExpressions("I arrived early.", [{ text: "ear" }] as Parameters<typeof matchExpressions>[1]))
      .toHaveLength(0);
  });
});
