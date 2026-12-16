import { describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import {
  getModelDescriptor,
  getProviderDescriptor,
  MODEL_CATALOG,
  PROVIDER_CATALOG,
  type ModelTask,
} from "@/server/models/catalog";
import { buildSettingsView } from "@/server/models/screen";
import { SCREEN_MODELS, SCREEN_PROVIDERS } from "@/server/models/screen-providers";
import { createTempDb } from "./helpers/db";

const SCREEN_TASK_TO_CATALOG: Record<string, ModelTask> = {
  dictation: "Dictation",
  writing: "Writing",
  practice: "Practice",
};

describe("models screen to engine contract", () => {
  it("derives the screen provider and model identities from the engine catalog", () => {
    expect(SCREEN_PROVIDERS.map((item) => item.id)).toEqual(PROVIDER_CATALOG.map((item) => item.id));
    expect(SCREEN_MODELS.map((item) => `${item.provider}:${item.model}:${item.task}`)).toEqual(
      MODEL_CATALOG.flatMap((item) => item.tasks.map((task) =>
        `${item.provider}:${item.model}:${task === "Dictation" ? "dictation" : task.toLowerCase()}`)),
    );
  });

  it("carries every model offered by the Models screen in MODEL_CATALOG with a matching task", () => {
    const missing: string[] = [];
    for (const item of SCREEN_MODELS) {
      const found = getModelDescriptor(item.provider, item.model);
      const want = SCREEN_TASK_TO_CATALOG[item.task];
      if (!found || !found.tasks.includes(want)) {
        missing.push(`${item.provider}:${item.model} for ${item.task}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("routes every offered screen model through a verified and enabled catalog provider", () => {
    const unroutable: string[] = [];
    for (const item of SCREEN_MODELS) {
      const found = getModelDescriptor(item.provider, item.model);
      const provider = getProviderDescriptor(item.provider);
      if (!found || !provider || !provider.verified || !provider.enabled) {
        unroutable.push(`${item.provider}:${item.model}`);
      }
    }
    expect(unroutable).toEqual([]);
  });

  it("lists each provider once across the screen, even when it serves both speech and text", () => {
    const ids = SCREEN_PROVIDERS.map((provider) => provider.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("shows each provider once in the real settings view, including More", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const view = buildSettingsView(learner.id, { db: temp.db });
      const ids = view.providers.map((provider) => provider.id);
      expect(new Set(ids).size).toBe(ids.length);
      const more = view.providers.filter((provider) => provider.more);
      expect(more.map((provider) => provider.id)).toContain("openai");
      // One OpenRouter row names both task kinds its catalog models serve.
      expect(view.providers.find((provider) => provider.id === "openrouter")?.serves).toBe("Text · Dictation");
      expect(view.providers.find((provider) => provider.id === "groq")?.serves).toBe("Text · Dictation");
      expect(view.providers.find((provider) => provider.id === "soniox")?.serves).toBe("Dictation");
    } finally {
      temp.cleanup();
    }
  });
});
