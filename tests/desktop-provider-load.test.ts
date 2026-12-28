import { describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { saveProviderKey } from "@/server/models/key-store";
import { buildSettingsView } from "@/server/models/screen";
import { providersToLoad } from "../desktop/src/provider-load";
import { createTempDb } from "./server/helpers/db";

const SECRET = Buffer.alloc(32, 7);

describe("desktop provider list loader", () => {
  it("loads a list for each kind of work the provider serves, and for no other", () => {
    const temp = createTempDb();
    try {
      const now = new Date();
      const learner = createByokSession({ db: temp.db, now }).learner;
      const options = { db: temp.db, secret: SECRET, now };
      saveProviderKey(learner.id, "groq", ["groq", "test", "credential", "123456789"].join("-"), {}, options);
      saveProviderKey(learner.id, "openrouter", ["sk", "or", "v1", "x".repeat(24)].join("-"), {}, options);
      saveProviderKey(learner.id, "cerebras", ["cerebras", "test", "credential", "123456789"].join("-"), {}, options);
      saveProviderKey(learner.id, "soniox", ["soniox", "test", "credential", "123456789"].join("-"), {}, options);
      const view = buildSettingsView(learner.id, options);
      const dictation = providersToLoad(view.providers, "dictation").map((p) => p.id);
      expect(dictation.sort()).toEqual(["groq", "openrouter", "soniox"]);
      const writing = providersToLoad(view.providers, "writing").map((p) => p.id);
      expect(writing.sort()).toEqual(["cerebras", "groq", "openrouter"]);
      // A server released earlier says the same in words only.
      const older = view.providers.map(({ kinds, ...rest }) => { void kinds; return rest; });
      expect(providersToLoad(older, "dictation").map((p) => p.id).sort()).toEqual(dictation);
    } finally { temp.cleanup(); }
  });
});
