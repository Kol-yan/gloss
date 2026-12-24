import type { Learner } from "../auth/sessions";
import { providerAccessForRequest, type ProviderAccess } from "../models/access";
import { ModelNotConfiguredError } from "../models/errors";
import { logPracticeFailure } from "./log";

// Preparation goes on after the response with the access this request brought.
// A key that stays in the browser is not kept anywhere else: when the server
// stops halfway, the unprepared words stay pending and the next poll, which
// brings the key again, goes on with them. Without a key a round that can
// already be played stays usable; only a round that cannot start fails.
export function preparationAccess(learner: Learner, request: Request, playable: boolean): ProviderAccess | null {
  try {
    return providerAccessForRequest(learner, request);
  } catch (error) {
    logPracticeFailure("preparation_access", error);
    if (playable && error instanceof ModelNotConfiguredError) return null;
    throw error;
  }
}
