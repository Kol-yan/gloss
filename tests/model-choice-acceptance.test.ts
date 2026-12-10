import { describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { saveProviderKey } from "@/server/models/key-store";
import { buildSettingsView, saveTaskChoice, settleChoices } from "@/server/models/screen";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { renderModels } from "../desktop/src/ai-view";
import { createTempDb } from "./server/helpers/db";

function fixture() {
  const temp = createTempDb();
  const learner = createByokSession({ db: temp.db }).learner;
  const options = { db: temp.db, secret: Buffer.alloc(32, 4) };
  saveProviderKey(learner.id, "groq", "fixture-connection", {}, options);
  const preferences = defaultModelPreferences();
  preferences.tasks.writing = { primary: { provider: "groq", model: "user-model" },
    fallback: { provider: "groq", model: "other-user-model" } };
  saveModelPreferences(learner.id, preferences, options);
  return { temp, learner, options };
}

describe("model choice acceptance", () => {
  it("keeps both saved non-catalog choices after connection reconciliation", () => {
    const f = fixture();
    try {
      settleChoices(f.learner.id, f.options);
      const view = buildSettingsView(f.learner.id, f.options).tasks.writing;
      expect(view.selected).toEqual({ provider: "groq", model: "user-model" });
      expect(view.backup).toEqual({ provider: "groq", model: "other-user-model" });
    } finally { f.temp.cleanup(); }
  });
  it("renders a persisted unknown choice even when the list no longer includes it", () => {
    const f = fixture();
    try {
      const html = renderModels(buildSettingsView(f.learner.id, f.options), "writing");
      expect(html).toContain('data-choice="groq|user-model"');
      expect(html).toContain('aria-checked="true"');
      expect(html).toContain("user-model");
      expect(html).not.toContain("Not checked");
    } finally { f.temp.cleanup(); }
  });
  it("accepts the same-provider fallback without dropping either model", () => {
    const f = fixture();
    try {
      expect(() => saveTaskChoice(f.learner.id, "writing",
        { provider: "groq", model: "openai/gpt-oss-120b" },
        { provider: "groq", model: "openai/gpt-oss-20b" }, f.options)).not.toThrow();
      const writing = buildSettingsView(f.learner.id, f.options).tasks.writing;
      expect(writing.fallbackModels.some((m) => m.provider === "groq" && m.model === "openai/gpt-oss-20b")).toBe(true);
    } finally { f.temp.cleanup(); }
  });
  it("opens a searchable list from a separate Fallback section", () => {
    const f = fixture();
    try {
      saveTaskChoice(f.learner.id, "writing", { provider: "groq", model: "openai/gpt-oss-120b" }, null, f.options);
      const html = renderModels(buildSettingsView(f.learner.id, f.options), "writing", null, true);
      expect(html).toContain("Used when the main model hits a limit or stops answering.");
      expect(html).toContain('id="ai-fallback-picker"');
      expect(html).toContain('type="search"');
    } finally { f.temp.cleanup(); }
  });
  it("opens discovery when a provider has no checked models for the task", () => {
    const f = fixture();
    try {
      const view = buildSettingsView(f.learner.id, f.options);
      view.tasks.writing.models = [];
      view.tasks.writing.selected = null;
      view.tasks.writing.allModels = [{ provider: "vercel", providerName: "Vercel", model: "new-text-model", name: "New text model", recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked: false }];
      const html = renderModels(view, "writing", null, false, true);
      expect(html).toContain("Browse all models <span class=\"count\">(1)</span>");
      expect(html).toContain("New text model");
      expect(html).not.toContain("No models are available");
    } finally { f.temp.cleanup(); }
  });

});
