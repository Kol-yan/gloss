import type { MeResponse } from "@/shared/contracts";

// Whether cloud AI can be offered for the signed-in learner.
// With keys on the server (always so in the Mac app) readiness is per task: the
// editor must use aiTasks.writing, not the coarse aiReady (Practice-ready must
// not enable Writing, and Writing-ready must not be hidden by a Practice gap).
// It never depends on a browser-stored key; only keySource "browser" does.
export function cloudAiAvailable(session: MeResponse, hasBrowserKey: boolean, task: "writing" | "practice" = "writing"): boolean {
  if (session.keySource === "server") return session.aiTasks?.[task].ready ?? session.aiReady === true;
  return session.aiEnabled && (session.keySource !== "browser" || hasBrowserKey);
}
