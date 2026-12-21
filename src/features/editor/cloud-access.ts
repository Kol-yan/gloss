import type { MeResponse } from "@/shared/contracts";

// Whether cloud AI can be offered for the signed-in learner.
// Embedded local (desktop app) mode: the app owns the provider keys and syncs
// them to the server, so readiness comes from the server-owned aiReady value
// and never from this browser's storage. Everywhere else a BYOK learner still
// needs the key saved in this browser.
export function cloudAiAvailable(session: MeResponse, hasBrowserKey: boolean): boolean {
  if (session.localDesktop) return session.aiReady === true;
  return session.aiEnabled && (session.accessMode !== "byok" || hasBrowserKey);
}
