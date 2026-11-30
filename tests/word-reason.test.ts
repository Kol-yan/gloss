import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WORD_REASON_LABEL, WordReason, WordReasonBubble, wordReasonText } from "@/components/word-reason";
import { PracticeAnswerDetails, PracticeSession, isDuplicateTranslation } from "@/components/practice-session";
import { ExpressionsScreen, WordDetails } from "@/features/expressions/expressions-screen";
import { createFixturePracticeClient, practiceFixtureExercises } from "@/lib/practice-session-fixtures";
import type { LearningWord, PracticeSessionAnswerView } from "@/shared/contracts";

const REASON = "You saved this common word; it is new to your practice.";

function answerView(overrides: Partial<PracticeSessionAnswerView> = {}): PracticeSessionAnswerView {
  const item = practiceFixtureExercises[3];
  return {
    exerciseId: item.exerciseId,
    reason: item.reason,
    taskType: item.taskType,
    correct: true,
    aiVerdict: null,
    feedback: null,
    checklist: [],
    word: item.word,
    isNew: false,
    wordStatus: "learning",
    frequency: item.frequency,
    ipa: item.ipa,
    meaning: item.meaning,
    translation: item.translation,
    example: item.example,
    comesBackText: "in 2 days",
    allowedReactions: ["already_know"],
    reaction: null,
    availableFeedbackActions: ["like_topic"],
    ...overrides,
  };
}

function wordItem(reason: string): LearningWord {
  return {
    expression: { id: "word-reason", text: "bottleneck", meaning: "A point that slows progress.", familiarity: "new" },
    reason,
    entries: [],
    nextPracticeLabel: null,
    due: false,
    status: "learning",
    source: "saved",
    expressionId: "word-reason",
    activeProgress: { acceptedUses: 0, requiredUses: 2 },
  };
}

describe("word reason", () => {
  it("normalizes whitespace but keeps the server sentence whole", () => {
    expect(wordReasonText(REASON)).toBe(REASON);
    expect(wordReasonText("  You saved this word\n to learn.  ")).toBe("You saved this word to learn.");
    expect(wordReasonText("Right on e.g. this edge, it stays.")).toBe("Right on e.g. this edge, it stays.");
    expect(wordReasonText("   ")).toBe("");
  });

  it("renders nothing without a reason, and leaves no empty control", () => {
    for (const reason of [undefined, null, "", "   "]) {
      const html = renderToStaticMarkup(createElement(WordReason, { reason }));
      expect(html).toBe("");
    }
  });

  it("exposes the reason through an accessible, labelled control", () => {
    const closed = renderToStaticMarkup(createElement(WordReason, { reason: REASON }));
    expect(closed).toContain(`aria-label="${WORD_REASON_LABEL}"`);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain("aria-controls=");
    expect(closed).not.toContain(REASON);
    expect(closed).not.toContain('role="tooltip"');
    // 32 px hit area with a 14 px circled question mark.
    expect(closed).toContain("h-8 w-8");
    expect(closed).toContain("h-3.5 w-3.5");

    const opened = renderToStaticMarkup(
      createElement(WordReasonBubble, { id: "reason-bubble", text: REASON, top: 100, left: 8, width: 256 }),
    );
    expect(opened).toContain('role="tooltip"');
    expect(opened).toContain(REASON);
    expect(opened).toContain("pointer-events-none fixed z-[90]");
    expect(opened).toContain("width:256px");
  });

  it("is placed next to the word on the practice answer card", () => {
    const withReason = renderToStaticMarkup(createElement(PracticeSession, {
      client: createFixturePracticeClient("correct"),
      initialFixture: "correct",
    }));
    expect(withReason).toContain(`aria-label="${WORD_REASON_LABEL}"`);
    // Closed on first paint: the control is there, the bubble is not mounted.
    expect(withReason).not.toContain(practiceFixtureExercises[3].reason);

    const withoutReason = renderToStaticMarkup(createElement(PracticeAnswerDetails, {
      answer: answerView({ reason: undefined }),
    }));
    expect(withoutReason).not.toContain(`aria-label="${WORD_REASON_LABEL}"`);
    expect(withoutReason).not.toContain("word-reason");
  });

  it("shows the sign in a collapsed My words row, with the bubble closed", () => {
    const html = renderToStaticMarkup(createElement(ExpressionsScreen, { items: [wordItem(REASON)] }));
    // The sentence itself mounts only when the sign is opened.
    expect(html).not.toContain(REASON);
    expect(html.split(`aria-label="${WORD_REASON_LABEL}"`)).toHaveLength(2);
  });

  it("leaves out the sign when a row has no reason", () => {
    const html = renderToStaticMarkup(createElement(ExpressionsScreen, { items: [wordItem("  ")] }));
    expect(html).not.toContain(`aria-label="${WORD_REASON_LABEL}"`);
  });

  it("hides a translation that only repeats the meaning", () => {
    expect(isDuplicateTranslation("Using few words while staying clear", "Using few words while staying clear.")).toBe(true);
    expect(isDuplicateTranslation("  using FEW words, while staying clear! ", "Using few words while staying clear")).toBe(true);
    expect(isDuplicateTranslation("encontrar una soluci\u00f3n", "find a solution")).toBe(false);
    expect(isDuplicateTranslation(null, "find a solution")).toBe(false);

    const repeated = renderToStaticMarkup(createElement(PracticeAnswerDetails, {
      answer: answerView({ meaning: "Using few words while staying clear", translation: "Using few words while staying clear." }),
    }));
    expect(repeated).toContain("Using few words while staying clear");
    expect(repeated).not.toContain("Translation:");

    const translated = renderToStaticMarkup(createElement(PracticeAnswerDetails, {
      answer: answerView({ meaning: "Change to fit a new situation", translation: "adaptarse a una nueva situaci\u00f3n" }),
    }));
    expect(translated).toContain("Translation:");
  });

  it("renders only the word details the engine actually has", () => {
    const full = renderToStaticMarkup(createElement(WordDetails, {
      details: {
        partOfSpeech: "verb",
        origin: "From an older root meaning loosen",
        morphology: "A plain base form",
        collocations: ["resolve an issue", "resolve a conflict"],
      },
    }));
    expect(full).toContain("Part of speech");
    expect(full).toContain("Origin");
    expect(full).toContain("Word structure");
    expect(full).toContain("Common phrases");
    expect(full).toContain("resolve an issue");

    const empty = renderToStaticMarkup(createElement(WordDetails, {
      details: { partOfSpeech: null, origin: null, morphology: null, collocations: [] },
    }));
    expect(empty).toBe("");
  });
});
