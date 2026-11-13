import { describe, expect, it } from "vitest";
import { getConfig } from "@/server/config";
import { BudgetExhaustedError } from "@/server/errors";
import { PRACTICE_OUTPUT_ROLE } from "@/server/models/roles";
import { evaluatePracticeOutput } from "@/server/practice/output-evaluation";
import { chatReply, db, fetchMock, installApp, login } from "./helpers/app";

installApp();

function checklist(taskType: "define_in_own_words" | "use_in_sentence", fail?: string) {
  const labels = taskType === "define_in_own_words"
    ? ["Target sense understood", "Explanation semantically correct", "No meaning-distorting errors"]
    : ["Word used in correct sense", "Part of speech correct", "Grammar acceptable", "Collocations and prepositions natural"];
  return labels.map((check) => ({ check, passed: check !== fail }));
}

describe("budgeted practice output evaluation", () => {
  it("asks for checklist facts and computes the verdict in code", async () => {
    const learner = login().learner;
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("use_in_sentence", "Grammar acceptable"),
      feedback: "The expression fits the context.",
      suggestedRewrite: "I resolved the issue before Friday.",
    }));
    const result = await evaluatePracticeOutput({
      learnerId: learner.id,
      taskType: "use_in_sentence",
      target: "resolve",
      meaning: "find a solution to a problem",
      partOfSpeech: "verb",
      response: "I resolved the issue before Friday.",
    });
    expect(result).toMatchObject({ verdict: "almost", checklist: checklist("use_in_sentence", "Grammar acceptable") });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(request.max_tokens).toBeGreaterThanOrEqual(2048);
    expect(request.response_format.json_schema.name).toBe("practice_output_evaluation");
    expect(request.messages[0].content).toContain("Do not return a verdict");
    expect(db().prepare("SELECT role, max_cost_micros, status FROM usage_reservations WHERE learner_id = ?")
      .get(learner.id)).toMatchObject({ role: "practice_output", max_cost_micros: expect.any(Number), status: "settled" });
  });

  it("fails on a critical checklist miss and enforces the configured cost ceiling", async () => {
    const learner = login().learner;
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("define_in_own_words", "Target sense understood"),
      feedback: "That explanation does not match the target meaning.",
      suggestedRewrite: "A better definition is to find a solution.",
    }));
    const failed = await evaluatePracticeOutput({
      learnerId: learner.id,
      taskType: "define_in_own_words",
      target: "resolve",
      meaning: "find a solution to a problem",
      partOfSpeech: "verb",
      response: "to create a new problem",
    });
    expect(failed.verdict).toBe("fail");
    expect(PRACTICE_OUTPUT_ROLE.maxTokens).toBeGreaterThanOrEqual(2048);
    await expect(evaluatePracticeOutput({
      learnerId: learner.id,
      taskType: "define_in_own_words",
      target: "resolve",
      meaning: "find a solution to a problem",
      partOfSpeech: "verb",
      response: "to find a solution",
    }, { config: { ...getConfig(), practiceOutputMaxCostMicros: 1 } })).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
