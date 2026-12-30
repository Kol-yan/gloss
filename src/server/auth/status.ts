import { MeResponse, NO_QUOTA } from "@/shared/contracts";
import { isAiEnabled, type BudgetDeps } from "../budget";
import { getConfig, isEmbeddedLocalModeActive } from "../config";
import { fundingSource, providerAccessForLearner, providerAccessForRequest, providerKey, usesBrowserKey } from "../models/access";
import type { KeyStoreOptions } from "../models/key-store";
import type { Learner } from "./sessions";
import { checkMemoryState } from "../sentence-cache/proofread-memory";
import { buildSettingsView } from "../models/screen";
import { listStoredKeys, readProviderKey } from "../models/key-store";
import { getDb } from "../db/connection";
import { BUILTIN_PROVIDER } from "@/shared/ai-settings";

// `request` is given where the browser may bring its own key, so that readiness
// is true for exactly this request.
export function learnerStatus(learner: Learner, deps: BudgetDeps = {}, request?: Request): MeResponse {
  const accessMode = fundingSource(learner.id, deps.db);
  const config = deps.config ?? getConfig();
  const localDesktop = isEmbeddedLocalModeActive(config);
  const statusDeps = { ...deps, config };
  const hostedKey = hasValidHostedKey(config.openRouter.apiKey);
  const aiEnabled = isAiEnabled(statusDeps) && (accessMode === "byok" || hostedKey);
  // In embedded mode the app, not the browser, owns the provider keys. A BYOK
  // learner is ready only when the kill switch is on and a saved key resolves;
  // missing or unreadable keys are simply "not ready", never an error here.
  const source = keySource(learner, accessMode, localDesktop, deps.db);
  const browserKeyReady = source === "browser" && request !== undefined && bringsKey(learner, request, deps.db);
  const aiReady = accessMode === "byok" && source !== "browser"
    ? aiEnabled && hasSavedProviderKey(learner, { db: deps.db, embeddedLocalMode: localDesktop })
    : aiEnabled && (source !== "browser" || browserKeyReady);
  const aiTasks = source === "browser" ? browserTasks(aiEnabled, browserKeyReady) : taskReadiness(learner, accessMode, aiEnabled, aiReady, !hostedKey && isAiEnabled(statusDeps), { db: deps.db, embeddedLocalMode: localDesktop });
  return MeResponse.parse({
    learner: {
      id: learner.id,
      displayName: learner.displayName,
      translationLanguage: learner.translationLanguage ?? null,
    },
    accessMode,
    keySource: source,
    ...checkMemoryState(learner, statusDeps),
    aiEnabled,
    aiReady,
    aiTasks,
    localDesktop,
    extensionUsed: extensionHasChecked(learner.id, deps.db),
    quotas: { proofread: NO_QUOTA, detect: NO_QUOTA, evaluate: NO_QUOTA, practice: NO_QUOTA, asrSeconds: NO_QUOTA },
    checkQuota: NO_QUOTA,
  });
}

function keySource(learner: Learner, accessMode: string, localDesktop: boolean, db: BudgetDeps["db"]): MeResponse["keySource"] {
  if (accessMode !== "byok") return "hosted";
  return usesBrowserKey(learner.id, { db, embeddedLocalMode: localDesktop }) ? "browser" : "server";
}

function bringsKey(learner: Learner, request: Request, db: BudgetDeps["db"]): boolean {
  try {
    providerAccessForRequest(learner, request, { db, embeddedLocalMode: false });
    return true;
  } catch {
    return false;
  }
}

function browserTasks(aiEnabled: boolean, hasKey: boolean): NonNullable<MeResponse["aiTasks"]> {
  const ready = aiEnabled && hasKey;
  const task: TaskReadiness = { ready, provider: hasKey ? "openrouter" : null, model: null,
    reason: ready ? null : aiEnabled ? "missing_key" : "ai_disabled" };
  return { writing: task, practice: { ...task } };
}

type TaskReadiness = { ready: boolean; provider: string | null; model: string | null; reason: "missing_key" | "model_not_selected" | "ai_disabled" | null };

// Readiness is per task/model, not one global flag: Practice can be ready
// (Groq chosen) while writing has no selected usable model, and vice versa.
// Hosted has no per-learner model choice, so both tasks mirror aiReady.
function taskReadiness(
  learner: Learner,
  accessMode: string,
  aiEnabled: boolean,
  aiReady: boolean,
  needsHostedKey: boolean,
  options: KeyStoreOptions,
): NonNullable<MeResponse["aiTasks"]> {
  const task = (ready: boolean, provider: string | null, model: string | null, reason: TaskReadiness["reason"]): TaskReadiness =>
    ({ ready, provider, model, reason: ready ? null : reason });
  if (accessMode !== "byok") {
    const reason = needsHostedKey ? "missing_key" : "ai_disabled";
    return { writing: task(aiReady, null, null, reason), practice: task(aiReady, null, null, reason) };
  }
  if (!aiEnabled) {
    const off: TaskReadiness = task(false, null, null, "ai_disabled");
    return { writing: off, practice: { ...off } };
  }
  let view: ReturnType<typeof buildSettingsView> | undefined;
  // Single source of truth: a saved choice/metadata row is NOT readiness.
  // Embedded keys live only in process memory (Mac Keychain stays owner), so
  // after a restart the row remains but readProviderKey returns null until
  // the next Mac sync. Readiness requires the actual key for the *selected*
  // provider — another provider's key does not make this task ready.
  const keyAvailable = (provider: string): boolean => {
    // The view names a model on this Mac only where it can run. It has no key.
    if (provider === BUILTIN_PROVIDER) return true;
    // Same suitability rule as providerAccessForLearner: presence alone is not
    // readiness — a synced but malformed/unsuitable key must not report ready.
    try { providerKey(readProviderKey(learner.id, provider, options), provider as never); return true; }
    catch { return false; }
  };
  let hasAnyKey = false;
  try {
    view = buildSettingsView(learner.id, options);
    hasAnyKey = listStoredKeys(learner.id, options).some((k) => keyAvailable(k.provider));
  } catch { /* treated as not ready below */ }
  const forTask = (selected: { provider: string; model: string } | null): TaskReadiness => {
    if (!selected) return task(false, null, null, hasAnyKey ? "model_not_selected" : "missing_key");
    return keyAvailable(selected.provider)
      ? task(true, selected.provider, selected.model, null)
      : task(false, selected.provider, selected.model, "missing_key");
  };
  return {
    writing: forTask(view?.tasks.writing.selected ?? null),
    practice: forTask(view?.tasks.practice.selected ?? null),
  };
}

function hasSavedProviderKey(learner: Learner, options: KeyStoreOptions): boolean {
  try {
    providerAccessForLearner(learner, options);
    return true;
  } catch {
    return false;
  }
}

function hasValidHostedKey(value: string | undefined): boolean {
  try {
    providerKey(value);
    return true;
  } catch {
    return false;
  }
}

// A recorded extension check run is the only reliable "the extension is in
// use" signal the server has. No record may just as well mean it is
// installed but has not checked anything yet, so callers must not read
// false as "not installed".
function extensionHasChecked(learnerId: string, db: BudgetDeps["db"]): boolean {
  try {
    const database = db ?? getDb();
    return database.prepare("SELECT 1 FROM check_runs WHERE learner_id = ? AND client = 'extension' LIMIT 1").get(learnerId) !== undefined;
  } catch {
    return false;
  }
}
