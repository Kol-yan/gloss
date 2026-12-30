// The only auth module that depends on Next's request context. Import it from
// route handlers and server components; scripts and tests use sessions.ts.
import { cookies, headers } from "next/headers";
import { requireLearnerFromToken, getSessionCookieName, renewSessionExpiry, type Learner } from "./sessions";
import { getDb } from "../db";
import { UnauthorizedError } from "../errors";
import { isEmbeddedLocalLearner } from "./embedded-local-state";
import { EMBEDDED_SESSION_HEADER } from "./embedded-local-secret";
import { getConfig, isEmbeddedLocalModeActive, servesApp } from "../config";

// Reads the session cookie of the current request. Throws UnauthorizedError
// when there is no valid session. There is no default learner.
export async function requireLearner(): Promise<Learner> {
  // cookies() also keeps the caller out of prerendering before the database is touched.
  const [store, requestHeaders] = await Promise.all([cookies(), headers()]);
  const config = getConfig();
  // The proxy already refuses these requests on the public site; a session left
  // in its database must not open anything either.
  if (!servesApp(config)) throw new UnauthorizedError();
  const embeddedLocal = isEmbeddedLocalModeActive(config);
  const token = (embeddedLocal ? requestHeaders.get(EMBEDDED_SESSION_HEADER) : null)
    ?? store.get(getSessionCookieName(undefined, requestHeaders.get("host") ?? undefined))?.value;
  const learner = requireLearnerFromToken(token);
  // This optional fence lets clients bind a follow-up write to the identity
  // they observed earlier. The session cookie remains the only authority.
  const expectedLearnerId = requestHeaders.get("x-gloss-learner");
  if (expectedLearnerId !== null && expectedLearnerId !== learner.id) throw new UnauthorizedError();
  renewSessionExpiry(token);
  return learner;
}

// For what belongs to this Mac and not to a learner's texts: the models on its
// disk and their folder.
export async function requireEmbeddedLearner(): Promise<Learner> {
  const learner = await requireLearner();
  if (!isEmbeddedLocalLearner(learner.id, getDb(), getConfig())) throw new UnauthorizedError();
  return learner;
}
