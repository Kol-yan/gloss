"use client";

// The one status line of the web app's practice answer screen: the same dot,
// text, action and "?" the Mac app and the extension draw. The model, the
// wording and the styles come from the shared module.
import { useEffect, useState } from "react";
import {
  STATUS_LINE_CSS,
  statusLineFor,
  type StatusActionId,
  type StatusProblem,
} from "@/shared/suggestions/ui/status-line";

export function StatusLine({
  problem,
  onAction,
  bare = false,
}: {
  problem: StatusProblem;
  onAction?: (id: StatusActionId) => void;
  bare?: boolean;
}) {
  const [hidden, setHidden] = useState(false);
  const [now] = useState(() => Date.now());
  const model = statusLineFor(problem, now);
  const hideAfter = model?.autoHideMs ?? null;
  useEffect(() => {
    if (hideAfter === null) return undefined;
    const timer = setTimeout(() => setHidden(true), hideAfter);
    return () => clearTimeout(timer);
  }, [hideAfter]);
  if (!model || hidden) return null;
  return (
    <div className={`st-line${bare ? " is-bare" : ""}`} role="status" data-severity={model.severity}>
      <style>{STATUS_LINE_CSS}</style>
      <i className="st-dot" aria-hidden="true" />
      <span className="st-text">{model.text}</span>
      {model.action ? (
        <button
          className="st-action"
          type="button"
          data-status-action={model.action.id}
          onClick={() => onAction?.(model.action!.id)}
        >
          {model.action.label}
        </button>
      ) : null}
      <span className="st-sp" />
      {model.reason ? (
        <button className="st-q" type="button" aria-label={`Why: ${model.reason}`} title={model.reason}>?</button>
      ) : null}
    </div>
  );
}
