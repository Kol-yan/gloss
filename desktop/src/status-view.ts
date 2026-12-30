// Maps what Rust sends with a card or window (a lasting problem, or a
// provider pause) to the one shared status line. The card and the window show
// it at the bottom, so it never pushes suggestions down; the badge says the
// same words on hover.
import {
  statusLineFor,
  type StatusLineModel,
  type StatusProblem,
} from "../../src/shared/suggestions/ui/status-line";

export type ProblemView = {
  /** A problem that lasts until it is fixed, as Rust reports it. */
  problem?: {
    kind: "key_rejected" | "key_missing" | "offline" | "no_model" | "mac_model" | "check_failed" | "update";
    provider?: string | null;
    /** Which side is too old, for "update". */
    target?: string | null;
    /** Why the model on this Mac cannot answer. */
    reason?: string | null;
  } | null;
  providerPauseUntil?: number | null;
  providerPauseFallbackConfigured?: boolean | null;
  providerPauseTask?: unknown;
};

export function lastingProblem(view: ProblemView): StatusProblem | null {
  const problem = view.problem;
  if (!problem) return null;
  switch (problem.kind) {
    case "key_rejected":
    case "key_missing":
      return { kind: problem.kind, provider: problem.provider ?? null };
    case "mac_model":
      return { kind: "mac_model", reason: problem.reason ?? "" };
    case "update":
      return { kind: "update", target: problem.target ?? "update_app" };
    default:
      return { kind: problem.kind };
  }
}

export function pauseProblem(view: ProblemView): StatusProblem | null {
  if (typeof view.providerPauseUntil !== "number") return null;
  return {
    kind: "paused",
    retryAtMs: view.providerPauseUntil,
    fallbackConfigured: view.providerPauseFallbackConfigured ?? null,
    task: view.providerPauseTask,
  };
}

/** The line to show, or null. A lasting problem goes before a pause. */
export function windowStatus(view: ProblemView, nowMs: number = Date.now()): StatusLineModel | null {
  const problem = lastingProblem(view) ?? pauseProblem(view);
  return problem ? statusLineFor(problem, nowMs) : null;
}

/** Whether the badge carries the problem dot (any lasting problem or pause). */
export function badgeHasProblem(view: ProblemView, nowMs: number = Date.now()): boolean {
  return windowStatus(view, nowMs) !== null;
}
