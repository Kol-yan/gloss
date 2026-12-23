// Maps what Rust sends with a card or window (a lasting problem, or a
// provider pause) to the one shared status line. The card never shows the
// pause itself: the dot on the badge says it. The window shows the line at
// the bottom, so it never pushes suggestions down.
import { fallbackSettingsTarget } from "../../src/shared/suggestions/ui/fallback-link";
import {
  renderStatusLine,
  statusLineFor,
  type StatusActionId,
  type StatusLineModel,
  type StatusProblem,
} from "../../src/shared/suggestions/ui/status-line";

export type ProblemView = {
  /** A problem that lasts until it is fixed, as Rust reports it. */
  problem?: {
    kind: "key_rejected" | "key_missing" | "offline" | "no_model" | "quota" | "check_failed" | "update";
    provider?: string | null;
    /** Which side is too old, for "update". */
    target?: string | null;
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

/** The line to show, or null. `includePause` is false for the small card. */
export function windowStatus(view: ProblemView, includePause: boolean, nowMs: number = Date.now()): StatusLineModel | null {
  const problem = lastingProblem(view) ?? (includePause ? pauseProblem(view) : null);
  return problem ? statusLineFor(problem, nowMs) : null;
}

/** Whether the badge carries the problem dot (any lasting problem or pause). */
export function badgeHasProblem(view: ProblemView, nowMs: number = Date.now()): boolean {
  return windowStatus(view, true, nowMs) !== null;
}

export function appendWindowStatus(
  host: Element,
  view: ProblemView,
  includePause: boolean,
  send: (command: string, args?: Record<string, unknown>) => unknown,
): void {
  const model = windowStatus(view, includePause);
  if (!model) return;
  host.append(renderStatusLine(model, {
    onAction: (id: StatusActionId) => {
      if (id === "fallback") void send("open_settings_page", { page: fallbackSettingsTarget(view.providerPauseTask).page });
      else if (id === "update-key") void send("open_settings_page", { page: "providers" });
      else if (id === "open-models") void send("open_settings_page", { page: "models" });
      else if (id === "retry") void send("status_retry");
    },
  }));
}
