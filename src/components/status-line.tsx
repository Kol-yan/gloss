"use client";

// The one status line of the web app (the editor and the practice answer
// screen): the same dot, text, action and "?" the Mac app and the extension draw. The model, the
// wording and the styles come from the shared module.
import { useEffect, useState, type CSSProperties } from "react";
import {
  STATUS_LINE_CSS,
  statusLineFor,
  type StatusActionId,
  type StatusProblem,
} from "@/shared/suggestions/ui/status-line";

// The site's own colours, so the line reads in its dark theme too.
const WEB_COLORS = {
  "--st-ink": "var(--color-ink)",
  "--st-action": "var(--color-accent)",
  "--st-error": "var(--color-error)",
  "--st-good": "var(--color-success)",
  "--st-hair": "var(--color-line)",
  "--st-q": "var(--color-ink-muted)",
  "--st-q-edge": "var(--color-ink-muted)",
} as CSSProperties;

export function StatusLine({
  problem,
  onAction,
  link,
  bare = false,
}: {
  problem: StatusProblem;
  onAction?: (id: StatusActionId) => void;
  /** Where the action leads, when it opens something instead of running here. */
  link?: { href: string; label: string };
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
    <div className={`st-line${bare ? " is-bare" : ""}`} role="status" data-severity={model.severity} style={WEB_COLORS}>
      <style>{STATUS_LINE_CSS}</style>
      <i className="st-dot" aria-hidden="true" />
      <span className="st-text">{model.text}</span>
      {model.action && link ? (
        <a className="st-action" href={link.href} aria-label={link.label}>{model.action.label}</a>
      ) : model.action ? (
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
