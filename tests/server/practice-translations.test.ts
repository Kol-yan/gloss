import { afterEach, describe, expect, it, vi } from "vitest";
import { PRACTICE_TRANSLATION_MAX_COST_MICROS } from "@/server/budget/provider-request";
import { PRACTICE_TRANSLATION_ROLE } from "@/server/models/roles";
import { createTempDb, insertLearner, testConfig } from "./helpers/db";
import {
  ensurePracticeTranslation,
  getCachedPracticeTranslation,
  practiceTranslationCacheKey,
} from "@/server/practice/translations";

const CURRENT_UTC_DAY = new Date();
const NOW = new Date(Date.UTC(
  CURRENT_UTC_DAY.getUTCFullYear(),
  CURRENT_UTC_DAY.getUTCMonth(),
  CURRENT_UTC_DAY.getUTCDate(),
  18,
));
const WORD = "resolve";
const MEANING = "to find a solution to a problem";

describe("shared practice translations", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses a fast 2048-token role with an explicit upper cost bound", () => {
    expect(PRACTICE_TRANSLATION_ROLE.tier).toBe("fast");
    expect(PRACTICE_TRANSLATION_ROLE.maxTokens).toBeGreaterThanOrEqual(2048);
    expect(PRACTICE_TRANSLATION_MAX_COST_MICROS).toBeGreaterThan(0);
  });

  it("shares one paid translation across learners and normalized duplicate requests", async () => {
    const temp = createTempDb();
    try {
      const firstLearner = insertLearner(temp.db, "pilot");
      const secondLearner = insertLearner(temp.db, "pilot");
      temp.db.prepare("UPDATE learners SET translation_language = 'es' WHERE id IN (?, ?)")
        .run(firstLearner, secondLearner);
      const config = testConfig({
        OPENROUTER_API_KEY: "sk-or-v1-" + "test".repeat(10),
        GLOSSY_MODEL_MOCK: "true",
      });
      const input = { word: WORD, meaning: MEANING, language: "es" };
      const repeat = { word: " Resolve ", meaning: "To find a solution to a problem", language: "es" };

      const [first, concurrent] = await Promise.all([
        ensurePracticeTranslation(firstLearner, input, { db: temp.db, now: NOW, config }),
        ensurePracticeTranslation(secondLearner, repeat, { db: temp.db, now: NOW, config }),
      ]);
      expect([first, concurrent].filter(Boolean)).toHaveLength(1);
      expect(getCachedPracticeTranslation(temp.db, input)).toBe("encontrar una soluci\u00f3n a un problema");
      expect(getCachedPracticeTranslation(temp.db, { ...input, language: "fr" })).toBeNull();

      expect(await ensurePracticeTranslation(secondLearner, repeat, { db: temp.db, now: NOW, config }))
        .toBe("encontrar una soluci\u00f3n a un problema");
      const reservations = temp.db.prepare(`SELECT role, max_cost_micros, status FROM usage_reservations
        WHERE role = 'practice_translation'`).all() as Array<{ role: string; max_cost_micros: number; status: string }>;
      expect(reservations).toHaveLength(1);
      expect(reservations[0].max_cost_micros).toBeGreaterThan(0);
      expect(reservations[0].max_cost_micros).toBeLessThanOrEqual(PRACTICE_TRANSLATION_MAX_COST_MICROS);
      expect(reservations[0].status).toBe("settled");
      expect(temp.db.prepare("SELECT COUNT(*) AS n FROM practice_translations").get()).toEqual({ n: 1 });
    } finally {
      temp.cleanup();
    }
  });

  it("releases an unreserved claim so another learner can try later", async () => {
    const temp = createTempDb();
    try {
      const firstLearner = insertLearner(temp.db, "pilot");
      const secondLearner = insertLearner(temp.db, "pilot");
      const input = { word: WORD, meaning: MEANING, language: "es" };
      const disabled = testConfig({ AI_ENABLED: "false" });
      expect(await ensurePracticeTranslation(firstLearner, input, {
        db: temp.db, now: NOW, config: disabled,
      })).toBeNull();
      expect(temp.db.prepare("SELECT COUNT(*) AS n FROM practice_translations").get()).toEqual({ n: 0 });
      expect(temp.db.prepare("SELECT COUNT(*) AS n FROM usage_reservations").get()).toEqual({ n: 0 });

      const enabled = testConfig({
        OPENROUTER_API_KEY: "sk-or-v1-" + "test".repeat(10),
        GLOSSY_MODEL_MOCK: "true",
      });
      expect(await ensurePracticeTranslation(secondLearner, input, {
        db: temp.db, now: NOW, config: enabled,
      })).toBe("encontrar una soluci\u00f3n a un problema");
      expect(temp.db.prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE role = 'practice_translation'").get())
        .toEqual({ n: 1 });
    } finally {
      temp.cleanup();
    }
  });

  it.each(["en", "none", null, undefined])("does not request or cache a translation for %s", async (language) => {
    const temp = createTempDb();
    try {
      const learner = insertLearner(temp.db, "pilot");
      const config = testConfig({
        OPENROUTER_API_KEY: "sk-or-v1-" + "test".repeat(10),
        GLOSSY_MODEL_MOCK: "true",
      });
      expect(await ensurePracticeTranslation(learner, { word: WORD, meaning: MEANING, language }, {
        db: temp.db, now: NOW, config,
      })).toBeNull();
      expect(temp.db.prepare("SELECT COUNT(*) AS n FROM practice_translations").get()).toEqual({ n: 0 });
      expect(temp.db.prepare("SELECT COUNT(*) AS n FROM usage_reservations").get()).toEqual({ n: 0 });
      expect(practiceTranslationCacheKey({ word: WORD, meaning: MEANING, language })).toBeNull();
    } finally {
      temp.cleanup();
    }
  });
});
