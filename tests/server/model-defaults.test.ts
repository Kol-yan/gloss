import { describe, expect, it } from "vitest";
import { getModelDescriptor, MODEL_CATALOG, PROVIDER_CATALOG } from "@/server/models/catalog";
import { SCREEN_MODELS, SCREEN_PROVIDERS } from "@/server/models/screen-providers";
import { choiceForTask, defaultModelPreferences } from "@/server/models/settings";

const EMBER = { provider: "openrouter", model: "meta/muse-ember-1.1" };
const GPT_OSS = { provider: "openrouter", model: "openai/gpt-oss-120b" };

describe("model defaults", () => {
  it("starts Writing, Practice and Answers on Ember with GPT-OSS as the fallback", () => {
    for (const task of ["writing", "practice", "answers"] as const) {
      expect(choiceForTask(defaultModelPreferences(), task)).toEqual({ primary: EMBER, fallback: GPT_OSS });
    }
  });

  it("recommends exactly the chosen models", () => {
    const recommended = new Set(SCREEN_MODELS.filter((model) => model.recommended)
      .map((model) => `${model.provider}:${model.model}`));
    expect([...recommended].sort()).toEqual([
      "groq:openai/gpt-oss-120b", "meta:muse-ember-1.1", "openrouter:meta/muse-ember-1.1",
      "soniox:stt-async-v6", "soniox:stt-rt-v6", "vercel:meta/muse-ember-1.1",
    ]);
  });

  it("recommends OpenRouter as the one key, with short labels", () => {
    expect(PROVIDER_CATALOG.find(({ id }) => id === "openrouter")?.recommended).toBe(true);
    expect(SCREEN_PROVIDERS.find(({ id }) => id === "openrouter")?.phrase).toBe("One key for text and dictation");
    // The phrase holds only while OpenRouter serves both.
    const served = MODEL_CATALOG.filter(({ provider }) => provider === "openrouter").flatMap(({ tasks }) => tasks);
    expect(served).toEqual(expect.arrayContaining(["Writing", "Practice", "Dictation"]));
    for (const screen of SCREEN_MODELS.filter(({ model }) => model.endsWith("muse-ember-1.1"))) {
      expect(screen.phrase).toBe("Low cost");
    }
    // "Low cost" holds only while Ember is the cheapest way in.
    expect(getModelDescriptor("openrouter", "meta/muse-ember-1.1")?.tooltip).toContain("$0.07 per million");
  });
});
