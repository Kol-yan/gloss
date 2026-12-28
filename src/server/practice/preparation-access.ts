import type { Learner } from "../auth/sessions";
import { isAiEnabled } from "../budget";
import { getConfig } from "../config";
import { providerAccessForRequest, resolveTextRoute, type ProviderAccess } from "../models/access";
import { ModelNotConfiguredError } from "../models/errors";
import { PRACTICE_GENERATION_ROLE } from "../models/roles";
import { logPracticeFailure } from "./log";

// Resolve only the access this request brings. A missing practice model lets
// the round start with ready-made tasks and leaves later tasks unprepared.
export function preparationAccess(learner: Learner, request: Request): ProviderAccess | null {
  const config = getConfig();
  if (!isAiEnabled({ config })) return null;
  try {
    const access = providerAccessForRequest(learner, request);
    // Operator-funded access can exist on a server that has no provider key.
    resolveTextRoute(access, config, PRACTICE_GENERATION_ROLE.tier);
    return access;
  } catch (error) {
    logPracticeFailure("preparation_access", error);
    if (error instanceof ModelNotConfiguredError) return null;
    throw error;
  }
}
