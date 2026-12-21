import { MeResponse } from "@/shared/contracts";
import { getBudgetStatus, getQuotaUsage, isAiEnabled, type BudgetDeps } from "../budget";
import { getConfig, isEmbeddedLocalModeActive } from "../config";
import { fundingSource, providerAccessForLearner, providerKey } from "../models/access";
import type { KeyStoreOptions } from "../models/key-store";
import type { Learner } from "./sessions";
import { checkMemoryState } from "../sentence-cache/proofread-memory";

export function learnerStatus(learner: Learner, deps: BudgetDeps = {}): MeResponse {
  const accessMode = fundingSource(learner.id, deps.db);
  const config = deps.config ?? getConfig();
  const localDesktop = isEmbeddedLocalModeActive(config);
  const statusDeps = { ...deps, config };
  const quotas = getQuotaUsage(learner, statusDeps);
  const aiEnabled = accessMode === "byok"
    ? isAiEnabled(statusDeps)
    : getBudgetStatus(statusDeps).aiAvailable && hasValidHostedKey(config.openRouter.apiKey);
  // In embedded mode the app, not the browser, owns the provider keys. A BYOK
  // learner is ready only when the kill switch is on and a saved key resolves;
  // missing or unreadable keys are simply "not ready", never an error here.
  const aiReady = accessMode === "byok"
    ? aiEnabled && hasSavedProviderKey(learner, { db: deps.db, embeddedLocalMode: localDesktop })
    : aiEnabled;
  return MeResponse.parse({
    learner: {
      id: learner.id,
      displayName: learner.displayName,
      translationLanguage: learner.translationLanguage ?? null,
    },
    accessMode,
    ...checkMemoryState(learner, statusDeps),
    aiEnabled,
    aiReady,
    localDesktop,
    quotas,
    checkQuota: quotas.detect,
  });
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
