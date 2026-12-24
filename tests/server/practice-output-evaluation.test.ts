import { describe, expect, it } from "vitest";
import { getConfig } from "@/server/config";
import { BudgetExhaustedError } from "@/server/errors";
import { PRACTICE_OUTPUT_ROLE } from "@/server/models/roles";
import { evaluatePracticeOutput, parsePracticeOutput } from "@/server/practice/output-evaluation";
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

  it("accepts a paraphrase, accepts a right sentence with another real meaning, and fails an unrelated answer", async () => {
    const learner = login().learner;
    // Paraphrase of the target sense: every check passes.
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("define_in_own_words"),
      answerSense: "given_meaning",
      feedback: "Yes — that captures the meaning.",
      suggestedRewrite: "To wait for something is to stay ready for it to happen.",
    }));
    await expect(evaluatePracticeOutput({
      learnerId: learner.id, taskType: "define_in_own_words", target: "wait for",
      meaning: "stay ready for something to happen", partOfSpeech: null,
      response: "to stay ready for it to happen",
    })).resolves.toMatchObject({ verdict: "pass" });

    // The task never showed which meaning it wants: another real one is right.
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("use_in_sentence", "Word used in correct sense"),
      answerSense: "another_real_meaning",
      feedback: "That's a real meaning, but here the practised sense is staying ready — check the context.",
      suggestedRewrite: "I'll wait for the bus.",
    }));
    await expect(evaluatePracticeOutput({
      learnerId: learner.id, taskType: "use_in_sentence", target: "go off",
      meaning: "explode or start ringing", partOfSpeech: "verb",
      response: "The milk went off, so I threw it away.",
    })).resolves.toMatchObject({ verdict: "pass" });

    // The same meaning with one more slip is a near miss, and an explanation of
    // a shown sentence still has only one right meaning.
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("use_in_sentence", "Grammar acceptable"),
      answerSense: "another_real_meaning", feedback: "Nearly.", suggestedRewrite: "The milk went off.",
    }));
    await expect(evaluatePracticeOutput({
      learnerId: learner.id, taskType: "use_in_sentence", target: "go off",
      meaning: "explode or start ringing", partOfSpeech: "verb", response: "The milk go off yesterday.",
    })).resolves.toMatchObject({ verdict: "almost" });
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("define_in_own_words"),
      answerSense: "another_real_meaning", feedback: "Another meaning.", suggestedRewrite: "",
    }));
    await expect(evaluatePracticeOutput({
      learnerId: learner.id, taskType: "define_in_own_words", target: "go off",
      meaning: "explode or start ringing", partOfSpeech: "verb", response: "to go bad, about food",
    })).resolves.toMatchObject({ verdict: "almost" });

    // Unrelated answer: fail, with the model naming the miss.
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("define_in_own_words", "Target sense understood"),
      answerSense: "no_real_meaning",
      feedback: "That describes something else. This one is about pausing to think before you speak.",
      suggestedRewrite: "Reflect means to think carefully about something.",
    }));
    await expect(evaluatePracticeOutput({
      learnerId: learner.id, taskType: "define_in_own_words", target: "reflect",
      meaning: "think carefully about something", partOfSpeech: null,
      response: "a shiny mirror",
    })).resolves.toMatchObject({ verdict: "fail" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("covers both meanings of talk about", async () => {
    const learner = login().learner;
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("use_in_sentence"),
      answerSense: "another_real_meaning",
      feedback: "That is a real use, but this task practises discussing something — check the context.",
      suggestedRewrite: "Let's talk about the plan.",
    }));
    await expect(evaluatePracticeOutput({
      learnerId: learner.id, taskType: "use_in_sentence", target: "talk about",
      meaning: "discuss something with someone", partOfSpeech: "verb phrase",
      response: "Talk about bad timing!",
    })).resolves.toMatchObject({ verdict: "pass" });
    // talk about in the practised sense passes on a paraphrase.
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: checklist("use_in_sentence"),
      answerSense: "given_meaning",
      feedback: "Yes, that uses it correctly.",
      suggestedRewrite: "Let's talk about the plan.",
    }));
    await expect(evaluatePracticeOutput({
      learnerId: learner.id, taskType: "use_in_sentence", target: "talk about",
      meaning: "discuss something with someone", partOfSpeech: "verb phrase",
      response: "We talked about the plan yesterday.",
    })).resolves.toMatchObject({ verdict: "pass" });
  });

  it("calls a sentence with the right meaning and wrong grammar close, never wrong", () => {
    const task = { taskType: "use_in_sentence" as const, target: "agree with", meaning: "have the same opinion", response: "I am agree with my brother." };
    const answer = (sense: string, ...failed: string[]) => JSON.stringify({
      answerSense: sense,
      checks: checklist("use_in_sentence").map((item) => ({ ...item, passed: !failed.includes(item.check) })),
      feedback: "You used it to show the same opinion, which is the right meaning.",
      fix: "Drop \u201Cam\u201D: \u201CI agree with my brother.\u201D",
      suggestedRewrite: "I agree with my brother.",
    });
    expect(parsePracticeOutput(answer("given_meaning", "Part of speech correct", "Grammar acceptable"), task)).toMatchObject({
      verdict: "almost",
      feedback: "The meaning is right. The wording needs a small change.",
      suggestedRewrite: "I agree with my brother.",
    });
    // A meaning claimed as real while nobody would word it so is not accepted.
    const lunch = parsePracticeOutput(answer("another_real_meaning", "Word used in correct sense", "Collocations and prepositions natural"),
      { ...task, target: "break down", meaning: "stop working", response: "I break down my lunch every day." });
    expect(lunch?.verdict).toBe("fail");
    expect(lunch?.feedback).not.toContain("can mean that too");
  });

  it("never shows rubric wording and keeps the model's example sentence", () => {
    const parsed = parsePracticeOutput(JSON.stringify({
      answerSense: "no_real_meaning",
      checks: checklist("define_in_own_words", "Target sense understood"),
      feedback: "The target sense was not understood.",
      gotIt: "Your explanation is semantically correct.",
      fix: "Think of an alarm clock in the morning.",
      example: "My alarm will go off at seven.",
      suggestedRewrite: "",
    }), { taskType: "define_in_own_words", target: "go off", meaning: "start ringing suddenly", response: "to go to sleep" });
    expect(parsed).toMatchObject({
      verdict: "fail", fix: "Think of an alarm clock in the morning.", example: "My alarm will go off at seven.",
    });
    expect(parsed?.gotIt).toBeUndefined();
    expect(parsed?.feedback).toBe("Your answer does not match the meaning. Read it below and look at the example.");
  });

  it("fails a blank answer without a model call", async () => {
    const learner = login().learner;
    await expect(evaluatePracticeOutput({
      learnerId: learner.id, taskType: "use_in_sentence", target: "in the meantime",
      meaning: "during the time between two events", partOfSpeech: null,
      response: "  ",
    })).resolves.toMatchObject({ verdict: "fail", feedback: expect.stringContaining("blank") });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
