import { describe, expect, it } from "vitest";
import { loadConfig } from "@/server/config";
import { cleanDictationFinal } from "@/server/dictation/editing";
import { chatReply, db, ENV, fetchMock, installApp, login } from "./helpers/app";

installApp();

describe("dictation cleanup delivery", () => {
  it.each([
    {
      name: "clean preserves a spoken self-correction",
      transcript: "um can you tell marcus that the the meeting is at four no sorry at five on tuesday",
      cleaned: "Can you tell Marcus that the meeting is at five on Tuesday?",
      level: "clean" as const,
    },
    {
      name: "grammar accepts a number and phrase correction",
      transcript: "she got two per cent rise",
      cleaned: "She got a 2% raise.",
      level: "grammar" as const,
    },
    {
      name: "rephrase accepts a meaning-preserving condition rewrite",
      transcript: "if the train stops, we cannot leave until the doors open",
      cleaned: "If the train stops, we must wait for the doors to open before leaving.",
      level: "rephrase" as const,
    },
  ])("delivers the $name instead of silently restoring the raw transcript", async ({ transcript, cleaned, level }) => {
    const { learner } = login();
    fetchMock.mockResolvedValueOnce(chatReply({ text: cleaned }));

    const result = await cleanDictationFinal(
      learner.id,
      transcript,
      { provider: "meta" },
      {
        config: loadConfig({ ...ENV, OPENROUTER_FAST_MODEL: "openai/gpt-oss-120b" }),
        db: db(),
        now: new Date(),
        level,
        requestId: `accepted-${level}`,
      },
    );

    expect(result).toBe(cleaned);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
