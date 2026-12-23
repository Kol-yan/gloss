import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { isAiOff, isQuota, isUnauthorized } from "@/features/api/client";
import { setupVoiceReason } from "@/features/speech/types";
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


// The live practice voice callback maps the three setup codes to a reason
// instead of a generic failure, so the voice field can show setup guidance.
describe("practice voice transcription keeps setup guidance", () => {
  it.each(["provider_key_missing", "model_not_selected", "provider_key_rejected"] as const)(
    "carries %s from the live practice callback",
    async (code) => {
      const source = readFileSync("src/components/practice-session.tsx", "utf8");
      const begin = source.indexOf("const transcribeVoice: Transcribe =");
      expect(begin).toBeGreaterThan(-1);
      const end = source.indexOf("\n  };", begin) + 5;
      const js = ts.transpileModule(source.slice(begin, end), {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const fn = new Function(
        "transcribe",
        "isUnauthorized",
        "markSessionLost",
        "setupVoiceReason",
        "isQuota",
        "isAiOff",
        `${js}; return transcribeVoice;`,
      )(
        async () => ({ ok: false, code, message: "raw provider wording" }),
        isUnauthorized,
        () => undefined,
        setupVoiceReason,
        isQuota,
        isAiOff,
      );
      const result = await fn(new Blob(), "attempt-1", new AbortController().signal);
      expect(result).toEqual({ ok: false, reason: code });
    },
  );
});
