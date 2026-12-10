import { describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { saveProviderKey } from "@/server/models/key-store";
import { buildSettingsView } from "@/server/models/screen";
import { providersToLoad } from "../desktop/src/provider-load";
import { createTempDb } from "./server/helpers/db";

const SECRET = Buffer.alloc(32, 7);

describe("desktop provider list loader", () => {
  it("loads OpenRouter for Dictation even though the server files it under Text", () => {
    const temp = createTempDb();
    try {
      const now = new Date();
      const learner = createByokSession({ db: temp.db, now }).learner;
      const options = { db: temp.db, secret: SECRET, now };
      saveProviderKey(learner.id, "groq", ["groq", "test", "credential", "123456789"].join("-"), {}, options);
      saveProviderKey(learner.id, "openrouter", ["sk", "or", "v1", "x".repeat(24)].join("-"), {}, options);
      const view = buildSettingsView(learner.id, options);
      expect(view.providers.find((p) => p.id === "openrouter")?.group).toBe("Text");
      const dictation = providersToLoad(view.providers, "Dictation", "dictation").map((p) => p.id);
      expect(dictation).toEqual(expect.arrayContaining(["groq", "openrouter"]));
      const writing = providersToLoad(view.providers, "Text", "writing").map((p) => p.id);
      expect(writing).toContain("openrouter");
      expect(writing).toContain("groq");
    } finally { temp.cleanup(); }
  });
});
