// The Mac field badge window. It draws the same round badge the browser
// extension shows: the brand mark when idle, a red-ringed count while
// suggestions are open. Numbers and names come from the shared suggestion
// view model; the window itself never takes focus (see tauri.conf.json).
import { byId, invoke, listen } from "./bridge";
import { badgeAccessibleName } from "../../src/shared/suggestions/view-model";
import { BADGE_BRAND_MARK_PATH, badgeState, renderBadge } from "../../src/shared/suggestions/ui/badge";

const badge = byId<HTMLButtonElement>("badge");

function brandMark(): string {
  return `<svg class="brand-mark" viewBox="0 0 60.5441 87.04" width="14" height="20" aria-hidden="true" focusable="false">`
    + `<path d="${BADGE_BRAND_MARK_PATH}" fill="#0d7a72"></path></svg>`;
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

function render(fixes: number) {
  renderBadge(
    {
      widget: badge,
      showCount,
      showBrand,
      clearOverlays,
    },
    badgeState(fixes, false, badgeAccessibleName(fixes)),
    brandMark(),
  );
  badge.dataset.fixes = String(fixes);
}

badge.addEventListener("click", () => {
  void invoke("badge_click").catch(() => undefined);
});

void listen<number>("badge", render);
