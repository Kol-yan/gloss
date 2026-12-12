import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SAMPLE_VOICE_TASK } from "@/features/practice/fixtures";
import type { VoiceView } from "@/features/speech/types";
import { VoiceTaskView } from "@/features/speech/voice-view";

const noop = () => undefined;

function render(view: VoiceView): string {
  return renderToStaticMarkup(
    createElement(VoiceTaskView, {
      task: SAMPLE_VOICE_TASK,
      view,
      hintShown: false,
      onStart: noop,
      onStop: noop,
      onCancel: noop,
      onConfirm: noop,
      onRecordAgain: noop,
      onTypeInstead: noop,
      onCheckAgain: noop,
      onShowHint: noop,
      onContinue: noop,
      onSkip: noop,
    }),
  );
}

describe("a speaking task from the first moment", () => {
  it("offers Type instead and Skip before anything is recorded", () => {
    const html = render({ kind: "idle" });
    expect(html).toContain("Start recording");
    expect(html).toContain("Type instead");
    expect(html).toContain("Skip");
  });

  it("opens an empty answer box labelled as the learner's own words when typing from the start", () => {
    const html = render({ kind: "confirm", transcript: "", typed: true });
    expect(html).toContain("Your answer:");
    expect(html).not.toContain("We heard:");
    expect(html).toContain("Record instead");
    expect(html).not.toContain("Fix anything we got wrong");
  });

  it("keeps the transcript wording after a recording", () => {
    const html = render({ kind: "confirm", transcript: "I resolve problems." });
    expect(html).toContain("We heard:");
    expect(html).toContain("Record again");
  });

  it("does not offer Skip while recording or while the answer is checked", () => {
    expect(render({ kind: "recording", elapsedMs: 1000 })).not.toContain(">Skip<");
    expect(render({ kind: "checking", transcript: "x" })).not.toContain(">Skip<");
  });
});
