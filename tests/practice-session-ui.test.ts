import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PracticeAnswerDetails,
  PracticeHintButton,
  PracticeHintList,
  PracticeSession,
  friendlyFailure,
  shouldKeepPollingReadiness,
  noticeForAnswerFailure,
} from "@/components/practice-session";
import type { PracticeSessionAnswerView } from "@/shared/contracts";
import { buildPracticeHintSteps } from "@/server/practice/hints";
import {
  createFixturePracticeClient,
  practiceFixtureExercises,
  rungFourVariantFixture,
  practiceFixtureHintSteps,
  practiceFixtureTranslation,
  type PracticeFixtureName,
} from "@/lib/practice-session-fixtures";

afterEach(() => vi.unstubAllGlobals());

function renderFixture(name: PracticeFixtureName): string {
  return renderToStaticMarkup(createElement(PracticeSession, {
    client: createFixturePracticeClient(name),
    initialFixture: name,
  }));
}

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

function renderAnswerDetails(overrides: Partial<PracticeSessionAnswerView> = {}): string {
  return renderToStaticMarkup(createElement(PracticeAnswerDetails, { answer: answerView(overrides) }));
}

function renderHintButton(hintLevel: number, hintStepCount: number): string {
  return renderToStaticMarkup(createElement(PracticeHintButton, { hintLevel, hintStepCount }));
}

describe("practice session UI", () => {
  it("puts a microphone in the corner of the answer field of an own-sentence task", () => {
    const html = renderFixture("voice-final");
    expect(html).toContain("Use it in a sentence");
    expect(html).toContain("bottleneck");
    expect(html).toContain('aria-label="Record your answer"');
    expect(html).toContain('placeholder="Type your answer in English"');
    expect(html).not.toContain("Tap to record");
    expect(html).not.toContain("Use this");
  });

  it("shows the recording time and the spoken text inside the field while recording", () => {
    const html = renderFixture("voice-recording");
    expect(html).toContain('aria-label="Stop recording"');
    expect(html).toContain("0:07");
    expect(html).toContain("I was reluctant to go there alone");
  });

  it("says plainly what went wrong with the microphone, in one line", () => {
    const html = renderFixture("voice-error");
    expect(html).toContain("We didn&#x27;t catch that. Try again, or type.");
  });

  it("gives every task type its own caption and clear instruction", () => {
    const cases = [
      ["cloze", "Complete the sentence", "Choose the missing expression."],
      ["meaning-recognition", "Meaning in context", "Choose the meaning of the highlighted expression."],
      ["definition-match", "Match the definition", "Choose the expression it describes."],
      ["collocation-fill", "Complete the sentence", "Write the missing expression."],
      ["meaning-to-word", "Recall the expression", "Write the expression with this meaning."],
      ["define-in-own-words", "Explain in your own words", "What does it mean? Use your own words."],
      ["use-in-sentence", "Use it in a sentence", "Write one sentence with this expression."],
    ] as const;

    for (const [fixture, caption, instruction] of cases) {
      const html = renderFixture(fixture);
      expect(html).toContain(caption);
      expect(html).toContain(instruction);
      expect(html).toContain('role="progressbar"');
    }
    expect(renderFixture("meaning-to-word")).toContain("Enter checks");
    const meaningToWord = renderFixture("meaning-to-word");
    expect(meaningToWord).toContain("Change your approach to fit new information.");
    expect(meaningToWord).not.toContain("The weather changed before the hike, so we packed different clothes.");
    expect(meaningToWord).not.toContain(practiceFixtureTranslation);
    expect(meaningToWord).not.toContain(">adapt</p>");
    const firstHint = renderFixture("meaning-to-word-hint");
    expect(firstHint).toContain("Translation");
    expect(firstHint).toContain(practiceFixtureTranslation);
    expect(firstHint.indexOf("Change to fit a new situation.")).toBeLessThan(firstHint.indexOf("Translation"));
    expect(firstHint.indexOf("Word structure")).toBeLessThan(firstHint.indexOf("Translation"));
    expect(renderFixture("wrong")).toContain("That does not match this task. Review the meaning and try another hint next time.");
    expect(renderFixture("define-in-own-words")).toContain("Enter checks your answer. Shift+Enter adds a new line in a multiline field.");
  });

  it("marks the exact highlighted expression and displays all three accumulated hints", () => {
    const highlighted = renderFixture("meaning-recognition");
    expect(highlighted).toContain("<mark>bottleneck</mark>");

    const labels = ["Word structure", "Common phrases", "Compare with"];
    for (const [index, fixture] of (["hint-1", "hint-2", "hint-3"] as const).entries()) {
      const html = renderFixture(fixture);
      for (const label of labels.slice(0, index + 1)) expect(html).toContain(`>${label}</span>`);
      // One clue per question: once a hint is shown the button is gone.
      expect(html).not.toMatch(/>(Hint|Another hint|Last hint)<\/button>/);
      expect(html).toContain("Hints shown");
    }
    const thirdHint = practiceFixtureHintSteps[2].toLocaleLowerCase();
    const cloze = practiceFixtureExercises[2];
    expect(thirdHint).not.toContain(cloze.answer.toLocaleLowerCase());
    expect(thirdHint).not.toContain(cloze.word.toLocaleLowerCase());
    expect(thirdHint).not.toContain("conc");
    expect((cloze.options ?? []).some((option) => thirdHint.includes(option.toLocaleLowerCase()))).toBe(false);
  });

  it("labels the variable steps produced by the server builder by their own kind", () => {
    const steps = buildPracticeHintSteps({
      expression: "resolve",
      answer: "resolve",
      meaning: "to find a solution to a problem",
      origin: null,
      morphology: "a prefix joined to a verb base",
      collocations: ["an issue with unclear ownership", "a concern raised in advance"],
      confusables: [],
      translation: null,
    });
    expect(steps).toHaveLength(2);
    const html = renderToStaticMarkup(createElement(PracticeHintList, {
      blocks: steps.map((text, index) => ({ level: index + 1, text })),
    }));
    expect(html).toContain(">Word structure</span>");
    expect(html).toContain(">Common phrases</span>");
    expect(html).not.toContain(">Meaning</span>");
    expect(html).not.toContain("Origin");
    expect(html).not.toContain("Used in phrases");
    expect(html).not.toContain("resolve");
    expect(html.indexOf(">Word structure</span>")).toBeLessThan(html.indexOf(">Common phrases</span>"));
  });

  it("keeps polling on the waiting screen after every planned item is ready", () => {
    const allReady = { status: "ready", ready: 9, total: 9 };
    expect(shouldKeepPollingReadiness(allReady, "waiting")).toBe(true);
    expect(shouldKeepPollingReadiness(allReady, "exercise")).toBe(false);
    expect(shouldKeepPollingReadiness({ ...allReady, status: "failed" }, "waiting")).toBe(false);
    expect(shouldKeepPollingReadiness({ status: "preparing", ready: 1, total: 9 }, "exercise")).toBe(true);
  });

  it("keeps the exit link to the editor on every screen of a round", () => {
    for (const fixture of ["cloze", "correct", "familiarity", "loading", "end"] as const) {
      const html = renderFixture(fixture);
      expect(html).toContain('aria-label="Practice session actions"');
      expect(html).toMatch(/<a class="practice-session-exit-link" aria-label="Exit practice" href="\/editor">/);
    }
  });

  it("shows a calm Correct card once, without duplicated result history", () => {
    const html = renderFixture("correct");
    expect(html.match(/>Correct</g) ?? []).toHaveLength(1);
    expect(html).toContain("adapt");
    expect(html).not.toContain("Still learning");
    expect(html).not.toContain("New to practice");
    expect(html).not.toContain("frequency");
    expect(html).not.toContain("New word");
    expect(html).toContain("US IPA");
    expect(html).toContain("Pronounce adapt");
    expect(html).toContain("Meaning");
    expect(html).toContain(`Translation: ${practiceFixtureTranslation}`);
    expect(html).toContain("Example");
    expect(html).toContain("Next review in 2 days");
    expect(html).not.toMatch(/20\d\d-\d\d-\d\d/);
    expect(html).not.toContain("This session · correct");
  });

  it("uses neutral Review copy and describes the word status in plain words", () => {
    const review = renderFixture("review");
    const newWord = renderFixture("new-word");
    const hiddenWord = renderFixture("hidden-word");
    expect(review).toContain(">Not quite</p>");
    expect(review).not.toContain("We’ll bring this back sooner");
    expect(review).not.toContain("Still learning");
    expect(newWord).not.toContain("New word");
    expect(newWord).not.toContain("New to practice");
    expect(newWord).not.toContain("Still learning");
    expect(newWord).not.toContain("practice-session-word-status");
    expect(newWord).toContain("practice-session-verdict-band");
    expect(newWord).not.toContain("frequency");
    expect(hiddenWord).not.toContain("practice-session-word-status");
    expect(hiddenWord).not.toContain("frequency");
  });

  it("marks the word of the day with its situation only on eligible own-sentence tasks", () => {
    const html = renderFixture("word-of-day");
    expect(html).toContain("Word of the day");
    expect(html).toContain("One person signs every order, so the whole team is waiting.");
    expect(renderFixture("use-in-sentence")).not.toContain("Word of the day");
    expect(renderFixture("define-in-own-words")).not.toContain("Word of the day");
    expect(renderFixture("cloze")).not.toContain("Word of the day");
  });

  it("hides answer rows without data and never shows a blank example", () => {
    const sparse = renderAnswerDetails({ translation: null, ipa: null, example: "   " });
    expect(sparse).toContain("Meaning");
    expect(sparse).not.toContain("Translation");
    expect(sparse).not.toContain("IPA");
    expect(sparse).not.toContain("Example");

    const blankExample = renderAnswerDetails({ example: "Call me ___ you arrive." });
    expect(blankExample).not.toContain("Example");
    expect(blankExample).not.toContain("___");

    const complete = renderAnswerDetails();
    expect(complete).toContain("Translation:");
    expect(complete).not.toContain("US IPA");
    expect(complete).toContain("Example");
  });

  it("offers one hint and takes the button away once it is shown", () => {
    expect(renderHintButton(0, 0)).toBe("");
    expect(renderHintButton(0, 1)).toContain(">Hint</button>");
    expect(renderHintButton(0, 3)).toContain(">Hint</button>");
    expect(renderHintButton(1, 2)).toBe("");
    expect(renderHintButton(1, 3)).toBe("");
  });

  it("uses text labels for reactions and renders the expanded reaction list", () => {
    const html = renderFixture("reactions-open");
    for (const label of ["I already knew it"]) {
      expect(html).toContain(label);
    }
    const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    for (const [, attributes, body] of buttons) {
      const text = body.replace(/<[^>]+>/g, "").trim();
      expect(text || attributes).toBeTruthy();
    }
  });

  it("shows model feedback, its checklist and the disagreement action", () => {
    const html = renderFixture("model-feedback");
    expect(html).not.toContain("Model feedback");
    expect(html).toContain("Your explanation captures the main idea.");
    expect(html).not.toContain("Try this");
    expect(readFileSync(path.join(process.cwd(), "src/components/practice-session.tsx"), "utf8")).toContain("I disagree with this check");
  });

  it("speaks to the learner in their own translation language, not a mismatched one", () => {
    expect(practiceFixtureTranslation).toMatch(/[\u0400-\u04ff]/);
    expect(renderFixture("new-word")).not.toMatch(/adaptarse/);
  });

  it("asks familiarity with four labeled choices", () => {
    const html = renderFixture("familiarity");
    expect(html).toContain("How well did you know it before today?");
    expect(html.indexOf(">adapt<")).toBeLessThan(html.indexOf("How well did you know it before today?"));
    for (const label of ["New to me", "Seen it before", "Know it, rarely use it", "I use it"]) {
      expect(html).toContain(label);
    }
  });

  it("renders loading and end states from local fixtures", () => {
    const loading = renderFixture("loading");
    const end = renderFixture("end");
    expect(loading).toContain("Getting your next word");
    expect(loading).toContain('role="status"');
    expect(renderFixture("waiting")).toContain("Getting your next word");
    expect(end).toContain("6 of 8 correct");
    expect(end).toContain("Start another round");
    expect(end).toContain('href="/editor">Done</a>');
    for (const gone of ["You spent", "Back to writing", "Set up your tools", "My words", "Practice complete</p>"]) {
      expect(end).not.toContain(gone);
    }
  });

  it("lists errors first with a verdict icon, due time and the meaning behind each row", () => {
    const html = renderFixture("end-errors");
    expect(html).toContain("3 of 6 correct");
    expect(html.indexOf(">in the meantime<")).toBeLessThan(html.indexOf(">go on<"));
    expect(html.indexOf(">rule out<")).toBeLessThan(html.indexOf(">go on<"));
    expect(html.indexOf(">go on<")).toBeLessThan(html.indexOf(">lodging<"));
    expect(html).toContain('aria-label="Almost"');
    expect(html).toContain('aria-label="Not quite"');
    expect(html).toContain("later today");
    expect(html).toContain("in 3 days");
    expect(html).toContain("decide that something is not possible");
    expect(html).toContain("<strong>ruled out</strong>");
  });

  it("makes Done the main action when there is nothing to repeat", () => {
    const html = renderFixture("end-wait");
    expect(html).not.toContain("Start another round");
    expect(html).toMatch(/<a class="practice-session-primary-button[^"]*" href="\/editor">Done/);
  });

  it("shows the question short with its context in a separate block", () => {
    const html = renderFixture("define-context");
    expect(html).toContain('class="practice-session-context"');
    expect(html).toContain("<mark>went off</mark>");
    expect(html).toContain("What does \u201Cwent off\u201D mean in this sentence?");
  });

  it("shows the right option of a missed choice inside the verdict band", () => {
    const html = renderFixture("wrong-choice");
    expect(html).toContain("<strong>Your answer</strong><span>");
    expect(html).toContain('<strong data-answer="">Answer</strong>');
  });

  it("keeps all fixture states local without calling fetch", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const names: PracticeFixtureName[] = [
      "preparing", "recognise", "meaning", "gap", "recall", "correct", "wrong", "end", "end-wait", "waiting", "error",
      "cloze", "meaning-recognition", "definition-match", "collocation-fill", "meaning-to-word", "meaning-to-word-hint", "define-in-own-words", "use-in-sentence", "voice-final",
      "context-recall", "example-completion",
      "hint-1", "hint-2", "hint-3", "review", "new-word", "reactions-open", "familiarity", "model-feedback", "loading",
      "word-of-day", "quota-answer", "quota-error", "sparse-answer", "round-wait", "hidden-word",
      "resume-hints",
    ];
    for (const name of names) expect(renderFixture(name)).not.toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps deterministic exercise fixtures aligned with their task contracts", () => {
    expect(practiceFixtureExercises.map(({ taskType }) => taskType)).toEqual([
      "meaning_recognition", "definition_match", "cloze", "meaning_to_word",
      "collocation_fill", "define_in_own_words", "use_in_sentence", "meaning_recognition",
    ]);
    for (const exercise of practiceFixtureExercises) {
      if (exercise.taskType === "meaning_recognition") expect(exercise.markedExpression).not.toBeNull();
      if (exercise.answerMode === "output") {
        // A sentence task shows the meaning to use; an explanation never does.
        expect(exercise.sentence).toBe(exercise.taskType === "use_in_sentence" ? exercise.meaning : "");
        expect(exercise.instruction).toContain(exercise.word);
      }
    }
  });

  it.each(["context-recall", "example-completion"] as const)("builds a resumable typed %s fixture", async (name) => {
    const result = await createFixturePracticeClient(name).next("fixture-session");
    expect(result.ok).toBe(true);
    if (!result.ok || result.data.status !== "ready" || !result.data.exercise) {
      throw new Error("expected a ready fixture exercise");
    }
    expect(result.data.exercise).toMatchObject({ answerMode: "typed", rung: 4 });
    expect(result.data.exercise.taskType).toBe(name === "context-recall" ? "context_recall" : "example_completion");
    expect(result.data.exercise.options).toBeNull();
  });

  it("tells the learner today's free checks are over when answer POST fails with quota_exceeded", async () => {
    // Regression: submitAnswer showed "try again in a moment" for quota_exceeded
    // instead of saying today's free checks are over, while keeping the answer.
    const notice = noticeForAnswerFailure({
      ok: false,
      code: "quota_exceeded",
      message: "Today's free demo is used up.",
    });
    expect(notice).toBe("Today's free checks are used up. Your answer wasn't checked.");
    expect(notice).not.toContain("try again in a moment");
  });

  it("sends a learner whose keys live on the server to the Mac app, never to a key form", () => {
    for (const code of ["provider_key_missing", "model_not_selected", "provider_key_rejected"] as const) {
      const failure = { ok: false as const, code, message: "raw provider error" };
      const page = friendlyFailure(failure, "prepare", { keySource: "server" });
      expect(page.action).toEqual({ label: "Providers help", href: "/settings" });
      expect(`${page.title} ${noticeForAnswerFailure(failure, "server")}`).toContain("gloss app");
      expect(noticeForAnswerFailure(failure, "server")).toContain("in the gloss app");
    }
  });

  it("names the missing setup step in plain words with one action to fix it", () => {
    const cases = [
      ["setup-key-missing", "provider_key_missing", "Practice needs your provider key.", "Add your provider key in Settings.", "Add key"],
      ["setup-key-rejected", "provider_key_rejected", "Your provider key isn't working.", "Update your provider key in Settings.", "Update key"],
    ] as const;
    for (const [fixture, code, title, notice, action] of cases) {
      const raw = { ok: false as const, code, message: "raw provider error: key rejected" };
      expect(noticeForAnswerFailure(raw)).toBe(`${notice} Your answer wasn't checked.`);
      const pageFailure = friendlyFailure(raw, "prepare");
      expect(pageFailure.title).toBe(title);
      expect(pageFailure.detail).toBeNull();
      expect(pageFailure.action).toEqual({ label: action, href: "/settings" });
      const page = renderFixture(fixture);
      expect(page).toContain(title.replace("'", "&#x27;"));
      expect(page).toContain('href="/settings"');
      expect(page).toContain(action);
      // The retry button cannot help here, and no engine wording shows.
      expect(page).not.toContain("Try again");
      expect(page).not.toContain("Providers");
      expect(page).not.toContain("gloss Settings");
      expect(page).not.toContain("Raw provider text");
      expect(page).not.toContain("Cloud checking is switched off");
    }
  });

  it("does not send anyone to Settings for a model the website cannot choose", () => {
    const raw = { ok: false as const, code: "model_not_selected" as const, message: "raw provider error" };
    expect(noticeForAnswerFailure(raw)).toBe("This server has no AI model set up. Your answer wasn't checked.");
    expect(friendlyFailure(raw, "prepare")).toEqual({ title: "This server has no AI model set up.", detail: null });
    const page = renderFixture("setup-model-unselected");
    expect(page).toContain("Try again");
    expect(page).not.toContain("Models");
    expect(page).not.toContain("Raw provider text");
  });

  it("does not label a generated fallback exercise as an ungraded answer", () => {
    const fallback = renderFixture("fallback-task");
    expect(fallback).not.toContain("This is a practice task without today&#x27;s AI help.");
    expect(renderFixture("model-feedback")).not.toContain("wasn&#x27;t graded");
    expect(renderFixture("correct")).not.toContain("wasn&#x27;t graded");
    expect(renderFixture("review")).not.toContain("wasn&#x27;t graded");
  });

  it("keeps quota-ungraded answer text neutral and complete", () => {
    const quotaError = renderFixture("quota-error");
    expect(quotaError).toContain("Today&#x27;s free checks are used up.");
    expect(quotaError).not.toContain("try again in a moment");
    const quotaAnswer = renderFixture("quota-answer");
    expect(quotaAnswer).toContain("Today&#x27;s free checks are used up. Your answer wasn&#x27;t checked.");
    expect(quotaAnswer).toContain("Not checked");
    expect(quotaAnswer).toContain("Try again");
    expect(quotaAnswer).toContain('data-severity="warn"');
    expect(quotaAnswer).not.toContain(">Review</p>");
    expect(quotaAnswer).not.toContain("___");
    expect(quotaAnswer).not.toContain("wasn&#x27;t graded");
    expect(renderFixture("sparse-answer")).not.toContain("Example");
  });

  it("describes an unchanged review schedule without repeating the internal status", () => {
    const html = renderFixture("quota-answer");
    expect(html).toContain("The review schedule stays the same.");
    expect(html).not.toContain("No schedule change");
    expect(html).not.toContain("We’ll bring it back No schedule change");
  });

  it("explains each familiarity option in one short line under its label", () => {
    const html = renderFixture("familiarity");
    for (const hint of [
      "I don’t recognize it yet.",
      "I follow it, but I don’t use it.",
      "Clear to me, rare in my speech.",
      "It comes out when I speak or write.",
    ]) expect(html).toContain(hint);
  });

  it("calls the free-answer submit Check, not Get feedback", () => {
    const html = renderFixture("define-in-own-words");
    expect(html).not.toContain("Get feedback");
    expect(html).toMatch(/<button[^>]*>Check<span/);
  });

  it("distinguishes a revealed answer from a wrong one and focuses Continue", () => {
    const src = readFileSync(path.join(process.cwd(), "src/components/practice-session.tsx"), "utf8");
    expect(src).toContain("Here’s the answer");
    expect(src).toContain("answerRevealed");
    expect(src).toContain("continueButtonRef.current?.focus({ preventScroll: true })");
    expect(src).not.toContain("Get feedback");
  });

  it("shows Hint and I don't know as real buttons with a 44px tap area", () => {
    const html = renderFixture("cloze");
    expect(html).toMatch(/<button class="practice-session-secondary-button"[^>]*>Hint/);
    expect(html).toMatch(/<button class="practice-session-secondary-button"[^>]*>I don&#x27;t know/);
    expect(html).not.toMatch(/practice-session-quiet-button[^>]*>I don&#x27;t know/);
    const css = readFileSync(path.join(process.cwd(), "src/components/practice-session.css"), "utf8");
    const rule = css.match(/\.practice-session-secondary-button \{[^}]*\}/)?.[0] ?? "";
    expect(rule).toMatch(/min-height:\s*44px/);
    expect(rule).toMatch(/border:\s*0;/);
  });

  it("says the meaning-recognition instruction once", () => {
    const html = renderFixture("meaning-recognition");
    expect(html.split("Choose the meaning of the highlighted expression.")).toHaveLength(2);
    expect(html).not.toContain("What does the highlighted expression mean?");
  });

  // Every task kind must give enough to answer: a gap, a highlighted
  // expression or a meaning, and an instruction that names what to do.
  it.each([
    "cloze", "meaning-recognition", "definition-match", "collocation-fill", "meaning-to-word",
    "context-recall", "example-completion", "define-in-own-words", "use-in-sentence",
  ] as const)("the %s task gives a cue to answer from and names what to do", (name) => {
    const exercise = name === "context-recall" || name === "example-completion"
      ? rungFourVariantFixture(name)
      : practiceFixtureExercises.find((item) => item.taskType === name.replaceAll("-", "_"));
    if (!exercise) throw new Error(`no fixture for ${name}`);
    const html = renderFixture(name);
    expect(exercise.instruction).toMatch(/^(Choose|Write|Complete|Explain)\b/);
    if (exercise.answerMode === "output") {
      expect(html).toContain(`>${exercise.word}</h1>`);
      expect(html).toContain(exercise.prompt);
    } else {
      expect(html).toContain(exercise.instruction);
    }
    const hasGap = exercise.sentence.includes("___");
    const hasHighlight = exercise.markedExpression !== null;
    const hasMeaning = exercise.prompt.trim().length > 0 && exercise.prompt !== exercise.instruction && exercise.taskType !== "meaning_recognition";
    const isOutput = exercise.answerMode === "output";
    const choiceHasSentence = exercise.answerMode === "choice" && exercise.sentence.trim().length > 0;
    expect(hasGap || hasHighlight || hasMeaning || isOutput || choiceHasSentence).toBe(true);
    if (name === "context-recall") {
      // A context sentence with neither a gap nor a highlight needs the meaning beside it.
      expect(hasGap || hasHighlight).toBe(false);
      expect(hasMeaning).toBe(true);
      expect(html).toContain(exercise.prompt);
      expect(html).toContain("Meaning");
    }
  });

  it("frames the meaning cue as a quiet block", () => {
    const css = readFileSync(path.join(process.cwd(), "src/components/practice-session.css"), "utf8");
    const cue = css.match(/\.practice-session-meaning-cue \{[^}]*\}/)?.[0] ?? "";
    expect(cue).toMatch(/border:\s*1px solid/);
    expect(cue).toMatch(/border-radius/);
    expect(cue).toMatch(/background:/);
  });
});

describe("round summary and round size on screen", () => {
  it("counts correct answers only and names no next round size", () => {
    const html = renderFixture("end-mixed");
    expect(html).toContain("1 of 2 correct");
    expect(html).toContain('aria-label="Not counted"');
    expect(html).toContain("next round");
    expect(html).not.toContain("New words come");
  });

  it("never calls a round complete when the model checked nothing, and offers Try again", () => {
    const html = renderFixture("end-unchecked");
    expect(html).not.toContain("Practice complete");
    expect(html).not.toContain("of 0 correct");
    expect(html).toContain("Not checked");
    expect(html).toContain("Try again");
    expect(html).toContain("These words come back next round.");
    // A normal round still reads as complete.
    expect(renderFixture("end")).toContain("Practice complete");
  });

  it("does not call a partly checked round complete and leads with the status line", () => {
    const html = renderFixture("end-partly-unchecked");
    expect(html).not.toContain("Practice complete");
    expect(html).toContain("Not checked");
    expect(html).toContain("Try again");
    expect(html).toContain("1 of 1 correct");
  });

  it("gives a phrase on the answer card its transcription and audio like a single word", () => {
    const html = renderFixture("phrase-answer");
    expect(html).toContain("align with");
    expect(html).toContain("Pronounce align with");
    expect(html).toContain("/\u0259\u02c8la\u026an w\u026a\u00f0/");
    // A word without a stored transcription still shows its audio.
    expect(renderFixture("sparse-answer")).toContain("Pronounce ");
  });

  it("adds no round size line to a short round", () => {
    expect(renderFixture("short-round")).not.toContain("are not due yet");
  });
  it("puts verdict feedback and already-known action before meaning, next review by Continue", () => {
    const html = renderFixture("model-feedback");
    const feedbackAt = html.indexOf("Your explanation captures the main idea");
    const meaningAt = html.indexOf("Meaning");
    const alreadyAt = html.indexOf("I already knew it");
    expect(feedbackAt).toBeGreaterThan(-1);
    expect(meaningAt).toBeGreaterThan(feedbackAt);
    expect(alreadyAt).toBeGreaterThan(-1);
    expect(alreadyAt).toBeLessThan(meaningAt);
    expect(html).toContain("Next review ");
    expect(html).not.toContain("Spelling:");
  });

});
