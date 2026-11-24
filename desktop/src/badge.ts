// The Mac field badge window. It draws the same round badge the browser
// extension shows: the brand mark when idle, a red-ringed count while
// suggestions are open, and a gray badge that only says "No text available"
// where an app does not let gloss read its text. Numbers and names come
// from the shared suggestion view model; the window itself never takes
// focus (see tauri.conf.json).
import { byId, invoke, listen } from "./bridge";
import { badgeAccessibleName } from "../../src/shared/suggestions/view-model";
import {
  BADGE_BRAND_MARK_PATH,
  BADGE_MARK_FILL,
  BADGE_MARK_FILL_UNAVAILABLE,
  NO_TEXT_LABEL,
  badgeState,
  renderBadge,
} from "../../src/shared/suggestions/ui/badge";

const OPEN_TITLE = "Open gloss writing suggestions";
const badge = byId<HTMLButtonElement>("badge");
let unavailable = false;

function brandMark(fill: string): string {
  return `<svg class="brand-mark" viewBox="0 0 60.5441 87.04" width="14" height="20" aria-hidden="true" focusable="false">`
    + `<path d="${BADGE_BRAND_MARK_PATH}" fill="${fill}"></path></svg>`;
}

function showCount(total: number): void {
  badge.querySelectorAll(".count").forEach((node) => node.remove());
  const count = document.createElement("span");
  count.setAttribute("class", "count");
  count.setAttribute("aria-hidden", "true");
  count.textContent = String(total);
  badge.append(count);
}

function showBrand(markSvg: string): void {
  badge.querySelectorAll(".brand-mark").forEach((node) => node.remove());
  badge.insertAdjacentHTML("beforeend", markSvg);
}

function clearOverlays(): void {
  badge.querySelectorAll(".count, .brand-mark").forEach((node) => node.remove());
}

const elements = { widget: badge, showCount, showBrand, clearOverlays };

function render(fixes: number) {
  unavailable = false;
  badge.classList.remove("unavailable");
  badge.title = OPEN_TITLE;
  renderBadge(elements, badgeState(fixes, false, badgeAccessibleName(fixes)), brandMark(BADGE_MARK_FILL));
  badge.dataset.fixes = String(fixes);
}

// The app gives no text to read: a gray badge whose only text is the label
// shown on hover. Clicking it opens nothing.
function renderUnavailable() {
  unavailable = true;
  renderBadge(elements, badgeState(0, false, NO_TEXT_LABEL), brandMark(BADGE_MARK_FILL_UNAVAILABLE));
  badge.classList.add("unavailable");
  badge.title = NO_TEXT_LABEL;
  badge.dataset.fixes = "0";
}

badge.addEventListener("click", () => {
  if (unavailable) return;
  void invoke("badge_click").catch(() => undefined);
});

void listen<number>("badge", render);
void listen<null>("badge-unavailable", renderUnavailable);
