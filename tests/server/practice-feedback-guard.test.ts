import { describe, expect, it } from "vitest";
import { contradictsVerdict, swapsExpression, usesExpression } from "@/server/practice/feedback-guard";
import { parsePracticeOutput } from "@/server/practice/output-evaluation";
import { buildPracticeFeedbackLines } from "@/server/practice/sessions";

const OTHER_SENTENCE = "We should consider every option carefully before we make a decision at work.";
const LABELS = ["Word used in correct sense", "Part of speech correct", "Grammar acceptable", "Collocations and prepositions natural"];

function read(input: { target: string; meaning: string; response: string }, raw: Record<string, unknown>, failed: string[] = []) {
  return parsePracticeOutput(JSON.stringify({
    answerMeans: "", answerSense: "given_meaning", usesExpression: true, gotIt: "", fix: "", example: "", suggestedRewrite: "", feedback: "",
    checks: LABELS.map((check) => ({ check, passed: !failed.includes(check) })), ...raw,
  }), { taskType: "use_in_sentence", ...input })!;
}

describe("advice about the learner's own sentence", () => {
  // Recorded in live rounds.
  it.each([
    ["write", "Replace 'make a decision' with a form of 'write'."],
    ["make sense", "Replace \"make a decision\" with \"make sense\" to convey clarity."],
    ["doubt", "Replace 'consider' with 'doubt' to show uncertainty."],
    ["talk about", "Replace 'consider' with 'talk about' to show the required meaning."],
  ])("asks for a new sentence when %s is missing, and never for a swap", (target, fix) => {
    const result = read({ target, meaning: "any meaning", response: OTHER_SENTENCE },
      { answerSense: "no_real_meaning", usesExpression: false, feedback: "Your sentence talks about making a decision.", fix }, LABELS.slice(0, 1));
    expect(result).toMatchObject({
      verdict: "fail", feedback: `Your sentence does not use \u201C${target}\u201D.`, fix: `Write a new sentence with \u201C${target}\u201D in it.`,
    });
  });

  it("trusts the text over the model when the expression is there", () => {
    const result = read({ target: "turn down", meaning: "refuse an offer", response: "They offered me the job, but I turned it down." },
      { usesExpression: false, feedback: "You used it for a job offer." });
    expect(result.verdict).toBe("pass");
  });

  it("recognizes inflected and split forms", () => {
    expect(usesExpression("The milk went off.", "go off")).toBe(true);
    expect(usesExpression("We had to put the meeting off.", "put off")).toBe(true);
    expect(usesExpression("Put the cup on the table and switch the lamp off.", "put off")).toBe(false);
    expect(usesExpression(OTHER_SENTENCE, "make sense")).toBe(false);
  });

  it.each([
    "Replace \u201Cbreak down\u201D with \u201Cprepare\u201D.",
    "Change 'break down' to 'eat' in your sentence.",
    "Use 'prepare' instead of 'break down'.",
    "Say 'eat' rather than 'break down' here.",
    "Remove 'break down' from the sentence.",
    "Use 'prepare' instead.",
    "The word 'prepare' would be better here.",
  ])("drops advice that gives the expression up: %s", (line) => {
    expect(swapsExpression(line, "break down")).toBe(true);
    const result = read({ target: "break down", meaning: "stop working", response: "I break down my breakfast every morning." },
      { answerSense: "no_real_meaning", feedback: "Breakfast cannot break down.", fix: line }, LABELS.slice(0, 1));
    expect(result.fix).toBeUndefined();
    const lines = buildPracticeFeedbackLines({ ...result, correct: false, taskType: "use_in_sentence" });
    expect(lines).toEqual([{ label: "Fix", text: "Use it with the meaning below." }]);
  });

  it.each([
    ["agree with", "Write \u201CI agree with\u201D instead of \u201CI am agree with\u201D."],
    ["agree with", "Remove 'am' and say 'I agree with my brother about this film.'"],
    ["look forward to", "Change 'meet' to 'meeting' after 'look forward to'."],
    ["break down", "Write about a car or a machine that can break down."],
  ])("keeps advice that keeps %s", (target, line) => {
    expect(swapsExpression(line, target)).toBe(false);
  });

  it("does not let a line contradict the verdict", () => {
    expect(contradictsVerdict("Your sentence is correct.", "fail")).toBe(true);
    expect(contradictsVerdict("Your sentence is not correct yet.", "fail")).toBe(false);
    expect(contradictsVerdict("The sentence is right, but here it means \u201Chand over\u201D.", "fail")).toBe(true);
    expect(contradictsVerdict("The expression does not fit here.", "pass")).toBe(true);
    expect(contradictsVerdict("You used it for a phone alarm.", "pass")).toBe(false);
    const right = read({ target: "go off", meaning: "start ringing suddenly", response: "My alarm went off at six." },
      { feedback: "This is wrong.", fix: "Use another verb.", suggestedRewrite: "My alarm rang at six." });
    expect(right).toMatchObject({ verdict: "pass", feedback: "Your answer fits the meaning.", suggestedRewrite: "" });
    expect(right.fix).toBeUndefined();
  });

  it("does not accept a sentence nobody would say, whatever meaning was found for it", () => {
    const lunch = { target: "break down", meaning: "stop working", response: "I break down my lunch every day." };
    expect(read(lunch, { answerSense: "another_real_meaning", answerNatural: false }).verdict).toBe("fail");
    // A grammar slip can make a sentence sound odd; that is a near miss.
    expect(read({ target: "agree with", meaning: "have the same opinion", response: "I am agree with him." },
      { answerNatural: false }, ["Grammar acceptable"]).verdict).toBe("almost");
  });

  it("accepts a sentence people really say when the model could not name its meaning", () => {
    const gym = { target: "work out", meaning: "find an answer by thinking", response: "My brother works out at the gym." };
    const raw = { answerSense: "no_real_meaning", answerNatural: true };
    expect(read(gym, raw, LABELS.slice(0, 1))).toMatchObject({
      verdict: "pass", feedback: "Your sentence is right. Here we practice another meaning: find an answer by thinking.",
    });
    expect(read(gym, { ...raw, answerNatural: false }, LABELS.slice(0, 1)).verdict).toBe("fail");
    expect(read(gym, raw, [LABELS[0], LABELS[3]]).verdict).toBe("fail");
  });

  it("accepts another real meaning and names the one practiced here", () => {
    const result = read({ target: "go off", meaning: "start ringing suddenly", response: "The milk went off, so I threw it away." },
      { answerSense: "another_real_meaning", feedback: "Not the meaning we want.", fix: "Write about an alarm." }, LABELS.slice(0, 1));
    expect(result).toMatchObject({ verdict: "pass", feedback: "Your sentence is right. Here we practice another meaning: start ringing suddenly." });
    // No correction may follow a right answer, whichever check the model failed.
    expect(buildPracticeFeedbackLines({ ...result, correct: true, taskType: "use_in_sentence" })).toEqual([]);
  });

  it("does not turn a right sentence into another one", () => {
    // Recorded: the model rewrote the milk sentence to be about an alarm.
    const result = read({ target: "go off", meaning: "start ringing suddenly", response: "The milk went off, so I threw it away." },
      { answerSense: "another_real_meaning", suggestedRewrite: "The alarm went off, so I got up." }, LABELS.slice(0, 1));
    expect(buildPracticeFeedbackLines({ ...result, correct: true, yourAnswer: "The milk went off, so I threw it away.", taskType: "use_in_sentence" })).toEqual([]);
  });

  it("does not call an invented meaning a real one", () => {
    const result = read({ target: "look after", meaning: "take care of someone", response: "We look after a new film on television last night." },
      { answerSense: "another_real_meaning", feedback: "Your sentence talks about watching a film." }, [LABELS[0], LABELS[2], LABELS[3]]);
    expect(result).toMatchObject({ verdict: "fail", feedback: "Your sentence talks about watching a film." });
  });

  it("shows a correction that quotes the answer", () => {
    const fix = "Change \u201Cis make sense\u201D to \u201Cmakes sense\u201D.";
    const result = read({ target: "make sense", meaning: "be clear", response: "Your plan is make sense for me." },
      { feedback: "The wording around the verb is wrong.", fix }, [LABELS[2]]);
    expect(buildPracticeFeedbackLines({ ...result, correct: true, yourAnswer: "Your plan is make sense for me.", taskType: "use_in_sentence" }))
      .toEqual([{ label: "Fix", text: fix }]);
  });

  it("keeps the line short for a long saved meaning", () => {
    const result = read({ target: "go off", meaning: "a very long meaning ".repeat(24), response: "The milk went off." }, { answerSense: "another_real_meaning" });
    expect(result.feedback.length).toBeLessThanOrEqual(240);
  });
});
