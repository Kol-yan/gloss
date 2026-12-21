import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { learnerStatus } from "@/server/auth/status";
import { setAiEnabled } from "@/server/budget";
import { replaceEmbeddedProviderKeys } from "@/server/models/key-store";
import { saveTaskChoice } from "@/server/models/screen";
import type { AppConfig } from "@/server/config";
import type { Learner } from "@/server/auth/sessions";
import { createTempDb, testConfig, type TempDb } from "./helpers/db";

const VALID_KEY = "sk-or-v1-" + "k".repeat(24);

let temp: TempDb;
beforeEach(() => { temp = createTempDb(); });
afterEach(() => temp.cleanup());

function embeddedConfig(overrides: Record<string, string> = {}): AppConfig {
  return testConfig({
    GLOSSY_EMBEDDED_LOCAL_MODE: "true",
    GLOSSY_PUBLIC_URL: "http://127.0.0.1:43180",
    ...overrides,
  });
}

function hostedLearner(): Learner {
  const id = "hosted-status-learner";
  temp.db.prepare(
    "INSERT INTO learners (id, display_name, quota_profile, funding_source, created_at) VALUES (?, 'Hosted', 'owner', 'hosted', ?)",
  ).run(id, new Date().toISOString());
  return { id, displayName: "Hosted", quotaProfile: "owner", fundingSource: "hosted" };
}

describe("learner status: identity separate from AI capability", () => {
  it("reports localDesktop and false aiReady in embedded mode without a synced provider key", () => {
    const config = embeddedConfig();
    const { learner } = createEmbeddedLocalSession({ db: temp.db, config });
    const deps = { db: temp.db, config };

    // Missing keys must not throw; the learner still exists and can write.
    const status = learnerStatus(learner, deps);
    expect(status).toMatchObject({ accessMode: "byok", localDesktop: true, aiEnabled: true, aiReady: false });
    expect(status.quotas.proofread.unlimited).toBe(true);
  });

  it("reports server-owned key readiness in embedded mode and honors the kill switch", () => {
    const config = embeddedConfig();
    const { learner } = createEmbeddedLocalSession({ db: temp.db, config });
    const deps = { db: temp.db, config };

    replaceEmbeddedProviderKeys(learner.id, [{
      provider: "openrouter",
      key: VALID_KEY,
      label: null,
      address: null,
      models: [],
      addedAt: new Date().toISOString(),
    }], { db: temp.db, embeddedLocalMode: true });

    const ready = learnerStatus(learner, deps);
    expect(ready).toMatchObject({ localDesktop: true, aiEnabled: true, aiReady: true });
    expect(JSON.stringify(ready)).not.toContain(VALID_KEY);

    setAiEnabled(false, { db: temp.db });
    expect(learnerStatus(learner, deps)).toMatchObject({ localDesktop: true, aiEnabled: false, aiReady: false });
  });

  it("reports per-task model readiness separately (practice ready ≠ writing ready)", () => {
    const config = embeddedConfig();
    const { learner } = createEmbeddedLocalSession({ db: temp.db, config });
    const deps = { db: temp.db, config };
    const groqKey = "gsk_" + "k".repeat(24);
    replaceEmbeddedProviderKeys(learner.id, [{
      provider: "groq", key: groqKey, label: null, address: null,
      models: ["openai/gpt-oss-120b"], addedAt: new Date().toISOString(),
    }], { db: temp.db, embeddedLocalMode: true });
    saveTaskChoice(learner.id, "practice", { provider: "groq", model: "openai/gpt-oss-120b" }, null, { db: temp.db, embeddedLocalMode: true });

    const status = learnerStatus(learner, deps);
    expect(status.aiTasks?.practice).toMatchObject({ ready: true, provider: "groq", model: "openai/gpt-oss-120b", reason: null });
    expect(status.aiTasks?.writing.ready).toBe(false);
    expect(status.aiTasks?.writing.reason).toBeTruthy();
    expect(JSON.stringify(status)).not.toContain(groqKey);
  });

  it("keeps hosted aiReady identical to the existing hosted aiEnabled logic", () => {
    const learner = hostedLearner();
    const readyConfig = testConfig({ GLOSSY_PUBLIC_URL: "http://localhost:3000", OPENROUTER_API_KEY: VALID_KEY });
    const ready = learnerStatus(learner, { db: temp.db, config: readyConfig });
    expect(ready).toMatchObject({ accessMode: "hosted", localDesktop: false, aiEnabled: true, aiReady: true });

    const missingKeyConfig = testConfig({ GLOSSY_PUBLIC_URL: "http://localhost:3000", OPENROUTER_API_KEY: "" });
    const paused = learnerStatus(learner, { db: temp.db, config: missingKeyConfig });
    expect(paused).toMatchObject({ localDesktop: false, aiEnabled: false, aiReady: false });
  });

  it("does not throw for a hosted-mode BYOK learner without a browser key on the server", () => {
    const { learner } = createByokSession({ db: temp.db });
    const status = learnerStatus(learner, { db: temp.db, config: testConfig() });
    // Public BYOK availability still depends on the browser key (cloudAiAvailable);
    // /api/me only reports server-owned readiness, which is false with no saved key.
    expect(status).toMatchObject({ accessMode: "byok", localDesktop: false, aiEnabled: true, aiReady: false });
  });
});
