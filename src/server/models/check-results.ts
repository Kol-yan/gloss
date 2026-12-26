// What the last request to a model showed. The settings screen puts a failure
// in the row of its model.
//
// Verdicts live only in memory, keyed by learner, key fingerprint, provider
// and model, bounded to the most recent entries. A verdict answers "this key
// reaches this model", so it dies with either side: rotating a key clears its
// verdicts. Nothing is persisted and no key is stored.
import { MODEL_NOT_FOUND_PRIVATE_MESSAGE, NO_PRIVATE_SERVICE_MESSAGE } from "./errors";

const MAX_CHECK_RESULTS = 128;
const checkResults = new Map<string, { ok: boolean; message: string }>();

function checkKey(learnerId: string, fingerprint: string, provider: string, model: string): string {
  return `${learnerId}\u0000${fingerprint}\u0000${provider}\u0000${model}`;
}

export function rememberCheckResult(
  learnerId: string, fingerprint: string, provider: string, model: string, result: { ok: boolean; message: string },
): void {
  if (checkResults.size >= MAX_CHECK_RESULTS) {
    const oldest = checkResults.keys().next().value;
    if (oldest !== undefined) checkResults.delete(oldest);
  }
  checkResults.set(checkKey(learnerId, fingerprint, provider, model), result);
}

export function readCheckResult(
  learnerId: string, fingerprint: string, provider: string, model: string,
): { ok: boolean; message: string } | undefined {
  return checkResults.get(checkKey(learnerId, fingerprint, provider, model));
}

/** A model that answers again is no longer marked as having no private service. */
export function forgetPrivacyFailure(learnerId: string, fingerprint: string, provider: string, model: string): void {
  const key = checkKey(learnerId, fingerprint, provider, model);
  const message = checkResults.get(key)?.message;
  if (message === NO_PRIVATE_SERVICE_MESSAGE || message === MODEL_NOT_FOUND_PRIVATE_MESSAGE) checkResults.delete(key);
}

export function clearCheckResults(learnerId: string, provider?: string): void {
  for (const key of [...checkResults.keys()]) {
    if (key.startsWith(`${learnerId}\u0000`) && (provider === undefined || key.split("\u0000")[2] === provider)) {
      checkResults.delete(key);
    }
  }
}
