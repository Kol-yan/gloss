import type { MeResponse } from "@/shared/contracts";
import type { KeyProblem } from "@/shared/provider-key-copy";

// Whether cloud AI can be offered for the signed-in learner.
// With keys on the server (always so in the Mac app) readiness is per task: the
// editor must use aiTasks.writing, not the coarse aiReady (Practice-ready must
// not enable Writing, and Writing-ready must not be hidden by a Practice gap).
// It never depends on a browser-stored key; only keySource "browser" does.
export function cloudAiAvailable(session: MeResponse, hasBrowserKey: boolean, task: "writing" | "practice" = "writing"): boolean {
  if (session.keySource === "server") return session.aiTasks?.[task].ready ?? session.aiReady === true;
  return session.aiEnabled && (session.keySource !== "browser" || hasBrowserKey);
}

/** A server started without a provider key, as in a first local run. Nothing was
 * used up there: AI waits for a key. */
export function serverHasNoKey(session: MeResponse): boolean {
  return session.keySource === "hosted" && session.aiTasks?.writing.reason === "missing_key";
}

/** What is wrong with the learner's key, when that is why AI cannot answer. */
export function keyProblem(session: MeResponse, access: { hasKey: boolean; keyRejected: boolean }): KeyProblem | null {
  if (serverHasNoKey(session)) return "provider_key_missing";
  if (session.keySource === "hosted" || !session.aiEnabled) return null;
  if (session.keySource === "browser" && !access.hasKey) return "provider_key_missing";
  return access.keyRejected ? "provider_key_rejected" : null;
}
