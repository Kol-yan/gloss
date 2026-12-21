import type { MeResponse } from "@/shared/contracts";

// Whether cloud AI can be offered for the signed-in learner.
// Embedded local (desktop app) mode: readiness is per task — the editor must
// use aiTasks.writing, not the coarse aiReady (Practice-ready must not enable
// Writing, and Writing-ready must not be hidden by a Practice gap). Never
// depends on a browser-stored key. Elsewhere BYOK still needs the browser key.
export function cloudAiAvailable(session: MeResponse, hasBrowserKey: boolean, task: "writing" | "practice" = "writing"): boolean {
  if (session.localDesktop) return session.aiTasks?.[task].ready ?? session.aiReady === true;
  return session.aiEnabled && (session.accessMode !== "byok" || hasBrowserKey);
}
