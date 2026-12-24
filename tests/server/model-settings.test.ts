import { describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import {
  defaultModelPreferences,
  hasSavedModelPreferences,
  readModelPreferences,
  saveModelPreferences,
} from "@/server/models/settings";
import { createTempDb } from "./helpers/db";

describe("learner model preferences", () => {
  it("stores a primary and optional fallback for each task, plus one role override", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const preferences = defaultModelPreferences();
      preferences.tasks.writing = {
        primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        fallback: { provider: "openrouter", model: "openai/gpt-oss-120b" },
      };
      preferences.tasks.practice = {
        primary: { provider: "openrouter", model: "meta/muse-spark-1.3" },
      };
      preferences.roleOverride = {
        role: "practice_output",
        task: "writing",
      };

      expect(hasSavedModelPreferences(learner.id, temp.db)).toBe(false);
      expect(saveModelPreferences(learner.id, preferences, { db: temp.db })).toEqual(preferences);
      expect(hasSavedModelPreferences(learner.id, temp.db)).toBe(true);
      expect(readModelPreferences(learner.id, temp.db)).toEqual(preferences);
      const stored = String(temp.db.prepare(
        "SELECT preferences_json FROM learner_model_preferences WHERE learner_id = ?",
      ).get(learner.id)?.preferences_json);
      expect(stored).not.toContain("apiKey");
      expect(stored).not.toContain("sk-");
    } finally {
      temp.cleanup();
    }
  });

  it("starts Writing on GPT-OSS 120B and Practice on Muse Spark 1.3", () => {
    const { writing, practice } = defaultModelPreferences().tasks;
    expect(writing.primary).toEqual({ provider: "openrouter", model: "openai/gpt-oss-120b" });
    expect(practice.primary).toEqual({ provider: "openrouter", model: "meta/muse-spark-1.3" });
  });

  it("keeps settings isolated by learner and supplies defaults when no row exists", () => {
    const temp = createTempDb();
    try {
      const first = createByokSession({ db: temp.db }).learner;
      const second = createByokSession({ db: temp.db }).learner;
      const choices = defaultModelPreferences();
      choices.tasks.writing.primary = { provider: "groq", model: "openai/gpt-oss-20b" };
      saveModelPreferences(first.id, choices, { db: temp.db });
      expect(readModelPreferences(first.id, temp.db)).toEqual(choices);
      expect(readModelPreferences(second.id, temp.db)).toEqual(defaultModelPreferences());
    } finally {
      temp.cleanup();
    }
  });

  it("rejects credential fields and multiple role overrides", () => {
    const preferences = defaultModelPreferences();
    preferences.tasks.writing.primary = {
      provider: "groq",
      model: "openai/gpt-oss-120b",
    };
    expect(() => saveModelPreferences("learner", {
      ...preferences,
      tasks: { ...preferences.tasks,
        writing: { primary: { provider: "groq", model: "openai/gpt-oss-120b", apiKey: "never-store-me" } } },
    })).toThrow(/Invalid model choice/);
    expect(() => saveModelPreferences("learner", {
      ...preferences,
      roleOverrides: [{ role: "proofread", choice: preferences.tasks.writing.primary }],
    })).toThrow(/credentials|Invalid/);
  });
});
