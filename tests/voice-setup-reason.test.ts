import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { isAiOff, isQuota, isUnauthorized } from "@/features/api/client";
import { SAMPLE_VOICE_TASK } from "@/features/practice/fixtures";
import { setupVoiceReason } from "@/features/speech/types";
import { VoiceTaskView } from "@/features/speech/voice-view";
import { MODEL_SETUP_ERROR_MESSAGES } from "@/shared/contracts";

describe("voice setup reasons", () => {
  it.each(["provider_key_missing", "model_not_selected", "provider_key_rejected"] as const)(
    "passes setup code %s through instead of generic failed",
    (code) => {
      expect(setupVoiceReason(code)).toBe(code);
    },
  );

  it("falls back to generic handling for non-setup codes", () => {
    expect(setupVoiceReason("internal")).toBeUndefined();
    expect(setupVoiceReason("quota_exceeded")).toBeUndefined();
    expect(setupVoiceReason("network")).toBeUndefined();
  });

  it("canonical setup messages exist for all three codes", () => {
    expect(MODEL_SETUP_ERROR_MESSAGES.provider_key_missing).toContain("Providers");
    expect(MODEL_SETUP_ERROR_MESSAGES.model_not_selected).toContain("Models");
    expect(MODEL_SETUP_ERROR_MESSAGES.provider_key_rejected).toContain("Providers");
  });
});

// The review finding: both voice transcription callbacks mapped the three
// setup codes to a generic failure, so VoiceTaskView showed retry copy.
// This replays each real callback and renders the real view.
describe("practice voice transcription keeps setup guidance", () => {
  it.each([
    ["src/components/practice-session.tsx", "transcribeVoice"],
    ["src/features/practice/practice-session.tsx", "transcribeAudio"],
  ])("%s carries all three setup codes to VoiceTaskView", async (filename, name) => {
    const source = readFileSync(filename, "utf8");
    const begin = source.indexOf(`const ${name}: Transcribe =`);
    expect(begin).toBeGreaterThan(-1);
    const end = source.indexOf("\n  };", begin) + 5;
    const js = ts.transpileModule(source.slice(begin, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    for (const [code, message, action] of [
      ["provider_key_missing", "Speech needs your provider key", "Add key"],
      ["model_not_selected", "Choose a model for speech", "Choose model"],
      ["provider_key_rejected", "Your provider key isn&#x27;t working", "Update key"],
    ] as const) {
      const rawMessage = `raw provider wording for ${code}`;
      const fn = new Function(
        "transcribe",
        "isUnauthorized",
        "markSessionLost",
        "setSessionLost",
        "isQuota",
        "isAiOff",
        "setupVoiceReason",
        `${js}; return ${name};`,
      )(
        async () => ({ ok: false, code, message: rawMessage }),
        isUnauthorized,
        () => undefined,
        () => undefined,
        isQuota,
        isAiOff,
        setupVoiceReason,
      );
      const result = await fn(new Blob(), "regression-attempt", new AbortController().signal);
      expect(result).toEqual({ ok: false, reason: code });
      const noop = () => undefined;
      const html = renderToStaticMarkup(
        createElement(VoiceTaskView, {
          task: SAMPLE_VOICE_TASK,
          view: { kind: "error", reason: result.reason },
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
      expect(html).toContain(message);
      // One useful action: a link to Settings, with "Type instead" still there.
      expect(html).toContain(`href="/settings"`);
      expect(html).toContain(action);
      expect(html).toContain("Type instead");
      expect(html).not.toContain("Providers");
      expect(html).not.toContain("gloss Settings");
      expect(html).not.toContain(rawMessage);
      expect(html).not.toContain("That was on our side");
      expect(html).not.toContain("Try again, or type your answer instead.");
    }
  });
});
