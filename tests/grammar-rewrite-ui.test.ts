import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  GRAMMAR_EYEBROW,
  GRAMMAR_INSTRUCTION,
  GRAMMAR_SOURCE_HELP,
  GRAMMAR_SOURCE_NOTE,
  GrammarRewrite,
} from "@/components/grammar-rewrite";
import { PracticeSession } from "@/components/practice-session";
import type { GrammarRewriteAnswerResponse, GrammarRewriteTask } from "@/shared/contracts";

const TASK: GrammarRewriteTask = {
  id: "t1",
  sentence: "Unless you will call me, I will leave.",
  wrongStart: 11,
  wrongEnd: 20,
  title: "will call → call",
};
const RESULT: GrammarRewriteAnswerResponse = {
  correct: true,
  fixed: "Unless you call me, I will leave.",
  fixedStart: 11,
  fixedEnd: 15,
  ruleLine: "After unless, use the present. Not will.",
};
const noop = () => undefined;

function render(props: Partial<Parameters<typeof GrammarRewrite>[0]> = {}) {
  return renderToStaticMarkup(createElement(GrammarRewrite, { task: TASK, onCheck: noop, onSkip: noop, onContinue: noop, ...props }));
}

describe("the rewrite task", () => {
  it("shows the learner's sentence with the wrong part struck and a field to rewrite it", () => {
    const html = render();
    expect(html).toContain(GRAMMAR_EYEBROW);
    expect(html).toContain(GRAMMAR_INSTRUCTION);
    expect(html).toContain('<del class="grammar-rewrite-del">will call</del>');
    expect(html).toContain("<textarea");
    expect(html).toContain("Skip");
    expect(html).toContain("Check answer");
  });

  it("does not offer a check until the sentence was changed", () => {
    expect(render()).toMatch(/<button[^>]*disabled=""[^>]*>Check answer<\/button>/);
  });

  it("after the check shows the fix, the rule and where the sentence came from", () => {
    const html = render({ result: RESULT });
    expect(html).toContain('<ins class="grammar-rewrite-ins">call</ins>');
    expect(html).toContain("After unless, use the present. Not will.");
    expect(html).toContain("Rewritten correctly");
    expect(html).toContain(GRAMMAR_SOURCE_NOTE);
    expect(html).toContain("Continue");
    expect(html).not.toContain(GRAMMAR_SOURCE_HELP);
  });

  it("names a wrong rewrite plainly as not yet, not a failure", () => {
    const html = render({ result: { ...RESULT, correct: false } });
    expect(html).toContain(">Not yet<");
    expect(html).not.toContain("Rewritten correctly");
    expect(html).not.toContain(">Review<");
  });

  it("is a screen of the practice session, counted in the progress bar", () => {
    const html = renderToStaticMarkup(createElement(PracticeSession, { initialFixture: "grammar-rewrite" }));
    expect(html).toContain(GRAMMAR_EYEBROW);
    expect(html).toContain('role="progressbar"');
    const answered = renderToStaticMarkup(createElement(PracticeSession, { initialFixture: "grammar-answer" }));
    expect(answered).toContain("grammar-rewrite-fixbox");
  });
});
