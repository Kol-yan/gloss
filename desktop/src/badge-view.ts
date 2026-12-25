// What the Mac field badge shows: the shared round badge face (red ring with
// the number of mistakes, teal ring with the round logo when there is none and
// a blue dot when a suggestion waits, grey ring where an app gives no text).
// Pure drawing, so tests can run it with a small fake DOM; badge.ts owns the
// window events.
import { badgeAccessibleName, badgeTitle, type BadgeProblem } from "../../src/shared/suggestions/view-model";
import { NO_TEXT_LABEL } from "../../src/shared/suggestions/ui/badge";
import { renderBadgeFace } from "../../src/shared/suggestions/ui/badge-face";

/** `problem` is true when Rust did not say which problem lasts. */
export type BadgeShown = { fixes: number; hints?: number; checking?: boolean; problem?: boolean | BadgeProblem } | { unavailable: true };

/** Every redraw replaces the glyphs. Chromium sends no click when the element
 * that received the press has been removed by the release, and pointer
 * capture on the button does not change that. So the glyphs take no pointer
 * events: a press on them lands on the button, which is never replaced. The
 * look is unchanged. */
function keepPressOnButton(badge: HTMLElement): void {
  for (const glyph of Array.from(badge.children)) {
    const style = glyph.getAttribute("style");
    if (style?.includes("pointer-events: none")) continue;
    glyph.setAttribute("style", [style, "pointer-events: none"].filter(Boolean).join("; "));
  }
}

/** Draws the badge face and its names. `tip` is the grey badge's own hover
 * label, put back after the face is redrawn. */
export function renderMacBadge(badge: HTMLElement, shown: BadgeShown, tip?: Element): void {
  const unavailable = "unavailable" in shown;
  const fixes = unavailable ? 0 : shown.fixes;
  const hints = unavailable ? 0 : shown.hints ?? 0;
  const checking = !unavailable && "checking" in shown && shown.checking === true;
  const reported = !unavailable && "problem" in shown ? shown.problem : undefined;
  const problem = Boolean(reported);
  const words = typeof reported === "object" ? reported : null;
  renderBadgeFace(badge, { mistakes: fixes, hints, checking, unavailable, problem });
  keepPressOnButton(badge);
  const name = unavailable ? NO_TEXT_LABEL : badgeAccessibleName({ mistakes: fixes, hints }, words);
  badge.setAttribute("aria-label", name);
  badge.title = unavailable ? NO_TEXT_LABEL : badgeTitle(words);
  badge.dataset.fixes = String(fixes);
  badge.dataset.hints = String(hints);
  badge.dataset.checking = String(checking);
  badge.dataset.problem = String(problem);
  if (tip) badge.append(tip);
}
