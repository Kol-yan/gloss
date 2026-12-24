import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { learnerStatus } from "@/server/auth/status";
import { setAiEnabled } from "@/server/budget";
import { removeProviderKey, replaceEmbeddedProviderKeys, saveProviderKey } from "@/server/models/key-store";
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
    expect(status).toMatchObject({ accessMode: "byok", localDesktop: true, keySource: "server", aiEnabled: true, aiReady: false });
    expect(status.quotas.proofread?.unlimited).toBe(true);
  });

  it("tells a server without a key from a demo that was switched off", () => {
    const learner = hostedLearner();
    const noKey = learnerStatus(learner, { db: temp.db, config: testConfig({ OPENROUTER_API_KEY: "" }) });
    expect(noKey).toMatchObject({ aiEnabled: false, aiTasks: { writing: { reason: "missing_key" }, practice: { reason: "missing_key" } } });
    for (const key of [VALID_KEY, ""]) {
      const off = learnerStatus(learner, { db: temp.db, config: testConfig({ OPENROUTER_API_KEY: key, AI_ENABLED: "false" }) });
      expect(off).toMatchObject({ aiEnabled: false, aiTasks: { writing: { reason: "ai_disabled" }, practice: { reason: "ai_disabled" } } });
    }
  });

  it("says where the key lives: hosted, in this browser, or saved on the server", () => {
    const deps = { db: temp.db, config: testConfig() };
    expect(learnerStatus(hostedLearner(), deps).keySource).toBe("hosted");

    const { learner } = createByokSession({ db: temp.db });
    expect(learnerStatus(learner, deps)).toMatchObject({ accessMode: "byok", keySource: "browser" });
    const store = { db: temp.db, secret: Buffer.alloc(32, 7) };
    saveProviderKey(learner.id, "groq", "gsk_" + "k".repeat(24), {}, store);
    expect(learnerStatus(learner, deps)).toMatchObject({ accessMode: "byok", keySource: "server" });
    removeProviderKey(learner.id, "groq", store);
    expect(learnerStatus(learner, deps).keySource).toBe("browser");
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

  it("after restart (metadata row only, no in-memory key) practice is NOT ready, even if another provider key exists", () => {
    const config = embeddedConfig();
    const { learner } = createEmbeddedLocalSession({ db: temp.db, config });
    const deps = { db: temp.db, config };
    // Post-restart DB state: metadata row for groq persists, but the embedded
    // key itself lived only in the old process memory.
    temp.db.prepare("INSERT INTO learner_provider_keys (learner_id, provider, sealed, label, address, models, added_at) VALUES (?, 'groq', NULL, NULL, NULL, ?, ?)")
      .run(learner.id, JSON.stringify(["openai/gpt-oss-120b"]), new Date().toISOString());
    saveTaskChoice(learner.id, "practice", { provider: "groq", model: "openai/gpt-oss-120b" }, null, { db: temp.db, embeddedLocalMode: true });
    // A different provider (openrouter) key is actually available in memory.
    replaceEmbeddedProviderKeys(learner.id, [{ provider: "openrouter", key: VALID_KEY, label: null, address: null, models: [], addedAt: new Date().toISOString() }], { db: temp.db, embeddedLocalMode: true });
    // replaceEmbeddedProviderKeys rewrites metadata too; restore groq metadata row to mirror restart+partial sync.
    temp.db.prepare("INSERT INTO learner_provider_keys (learner_id, provider, sealed, label, address, models, added_at) VALUES (?, 'groq', NULL, NULL, NULL, ?, ?) ON CONFLICT (learner_id, provider) DO NOTHING")
      .run(learner.id, JSON.stringify(["openai/gpt-oss-120b"]), new Date().toISOString());

    const status = learnerStatus(learner, deps);
    expect(status.aiTasks?.practice).toMatchObject({ ready: false, provider: "groq", model: "openai/gpt-oss-120b", reason: "missing_key" });
  });

  it("synced but unsuitable key for selected provider is NOT ready, even if another valid key exists", () => {
    const config = embeddedConfig();
    const { learner } = createEmbeddedLocalSession({ db: temp.db, config });
    const deps = { db: temp.db, config };
    // Short/invalid Groq key passes the lenient sync channel but router-side
    // providerKey() rejects it; a valid OpenRouter key must not rescue Groq tasks.
    replaceEmbeddedProviderKeys(learner.id, [
      { provider: "groq", key: "x", label: null, address: null, models: ["openai/gpt-oss-120b"], addedAt: new Date().toISOString() },
      { provider: "openrouter", key: VALID_KEY, label: null, address: null, models: [], addedAt: new Date().toISOString() },
    ], { db: temp.db, embeddedLocalMode: true });
    saveTaskChoice(learner.id, "practice", { provider: "groq", model: "openai/gpt-oss-120b" }, null, { db: temp.db, embeddedLocalMode: true });
    saveTaskChoice(learner.id, "writing", { provider: "groq", model: "openai/gpt-oss-120b" }, null, { db: temp.db, embeddedLocalMode: true });

    const status = learnerStatus(learner, deps);
    expect(status.aiTasks?.practice).toMatchObject({ ready: false, provider: "groq", reason: "missing_key" });
    expect(status.aiTasks?.writing).toMatchObject({ ready: false, provider: "groq", reason: "missing_key" });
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
