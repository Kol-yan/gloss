import { describe, expect, it } from "vitest";
import { buildPracticeFeedbackLines } from "@/server/practice/sessions";
import { feedbackLinesFor } from "@/features/practice/feedback-panel";
import { installApp } from "./helpers/app";

installApp();

const RUBRIC_WORDS = ["Target sense understood", "Explanation semantically correct", "No meaning-distorting errors", "Correct on:"];

describe("learner-facing practice feedback lines", () => {
  it("never exposes internal rubric labels and uses one concrete line each", () => {
    const lines = buildPracticeFeedbackLines({
      verdict: "almost",
      correct: true,
      taskType: "define_in_own_words",
      checklist: [
        { check: "Target sense understood", passed: true },
        { check: "Explanation semantically correct", passed: false },
        { check: "No meaning-distorting errors", passed: true },
      ],
      feedback: "The main feedback sentence.",
      yourAnswer: "It means finding a solution.",
      gotIt: "You named the right idea.",
      fix: "Say it without the extra clause.",
      suggestedRewrite: "To find a solution to a problem.",
    });
    const text = lines.map((l) => l.text).join(" ");
    for (const word of RUBRIC_WORDS) expect(text).not.toContain(word);
    expect(lines.filter((l) => l.label === "Got it")).toHaveLength(1);
    expect(lines.filter((l) => l.label === "Fix")).toHaveLength(1);
    expect(lines.map((l) => l.label)).not.toContain("Polish");
    expect(text).not.toContain("It means finding a solution.");
    expect(text).not.toContain("The main feedback sentence.");
  });

  it("omits a line that only repeats the main feedback", () => {
    const lines = buildPracticeFeedbackLines({
      verdict: "pass",
      correct: true,
      taskType: "use_in_sentence",
      checklist: [{ check: "Word used in correct sense", passed: true }],
      feedback: "Nice work here.",
      yourAnswer: "I resolved it.",
      gotIt: "Nice work here.",
    });
    expect(lines.map((l) => l.label)).not.toContain("Got it");
  });

  it("omits Got it for old evaluations that have no concrete model line", () => {
    const lines = buildPracticeFeedbackLines({
      verdict: "pass",
      correct: true,
      taskType: "define_in_own_words",
      checklist: [
        { check: "Target sense understood", passed: true },
        { check: "Explanation semantically correct", passed: true },
        { check: "No meaning-distorting errors", passed: true },
      ],
      feedback: "That explanation matches the target meaning.",
      yourAnswer: "To find a solution to a problem.",
    });
    expect(lines.map((l) => l.label)).not.toContain("Got it");
    expect(lines.map((l) => l.label)).not.toContain("Polish");
  });

  it("shows no praise next to Not quite", () => {
    const lines = buildPracticeFeedbackLines({
      verdict: "fail", correct: false, taskType: "define_in_own_words",
      checklist: [{ check: "Target sense understood", passed: false }, { check: "No meaning-distorting errors", passed: true }],
      feedback: "You described going to bed.", gotIt: "You wrote a full sentence.", fix: "Think of an alarm clock.",
    });
    expect(lines).toEqual([{ label: "Fix", text: "Think of an alarm clock." }]);
  });

  it("omits a Fix that semantically restates the main feedback in other words", () => {
    const lines = buildPracticeFeedbackLines({
      verdict: "fail",
      correct: false,
      taskType: "use_in_sentence",
      checklist: [{ check: "Word used in correct sense", passed: false }],
      feedback: "Use the expression in the sense the task is about, not the other sense.",
      yourAnswer: "The milk went off.",
      fix: "Use it in the sense the task set, not another sense.",
    });
    expect(lines.map((l) => l.label)).not.toContain("Fix");
  });

  it("curated panel lines do not quote the answer or add Polish", () => {
    const lines = feedbackLinesFor(
      { verdict: "used_well", message: "Well done.", correction: "I resolved it on Friday.", target: "resolve" } as never,
      "I resolve it Friday.",
    );
    expect(JSON.stringify(lines)).not.toContain("I resolve it Friday");
    expect(lines.map((l) => l.label)).not.toContain("Polish");
  });
});
