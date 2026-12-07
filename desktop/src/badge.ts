// The Mac field badge window. It draws the same round badge the browser
// extension shows (shared badge face): the round logo when nothing is open,
// a red ring with the count while suggestions are open, and a gray badge
// that only says "No text available" where an app does not let gloss read
// its text. The window itself never takes focus (see tauri.conf.json).
import { byId, invoke, listen } from "./bridge";
import { NO_TEXT_LABEL, badgeDragDelta } from "../../src/shared/suggestions/ui/badge";
import { renderMacBadge } from "./badge-view";

const badge = byId<HTMLButtonElement>("badge");
let unavailable = false;
let fixes = 0;
let checking = false;

// The system tooltip does not show while another app is frontmost, so the
// gray badge draws its own "No text available" hover label inside the panel.
const tip = document.createElement("span");
tip.className = "badge-tip";
tip.hidden = true;
tip.textContent = NO_TEXT_LABEL;
badge.append(tip);

badge.addEventListener("mouseenter", () => {
  if (unavailable) {
    tip.hidden = false;
    void invoke("badge_tip", { show: true }).catch(() => undefined);
  }
});

badge.addEventListener("mouseleave", () => {
  if (!tip.hidden) {
    tip.hidden = true;
    void invoke("badge_tip", { show: false }).catch(() => undefined);
  } else {
    tip.hidden = true;
  }
});

// Badge drag: the learner can drag the badge around the field. The Rust
// side remembers the offset per app (see badge_offset_key in windows.rs).
let dragStart: { x: number; y: number } | null = null;
let suppressClickAfterDrag = false;

badge.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  dragStart = { x: event.screenX, y: event.screenY };
  badge.setPointerCapture(event.pointerId);
});

badge.addEventListener("pointerup", (event) => {
  if (!dragStart) return;
  const delta = badgeDragDelta(dragStart, { x: event.screenX, y: event.screenY });
  dragStart = null;
  if (delta) {
    void invoke("badge_drag", { dx: delta.dx, dy: delta.dy }).catch(() => undefined);
    suppressClickAfterDrag = true;
  }
});

function render(count?: number) {
  unavailable = false;
  if (count !== undefined) fixes = count;
  renderMacBadge(badge, { fixes, checking }, tip);
}

// The app gives no text to read: a gray badge whose only text is the label
// shown on hover. Clicking it opens nothing.
function renderUnavailable() {
  unavailable = true;
  renderMacBadge(badge, { unavailable: true }, tip);
}

badge.addEventListener("click", () => {
  if (suppressClickAfterDrag) {
    suppressClickAfterDrag = false;
    return;
  }
  if (unavailable) return;
  void invoke("badge_click").catch(() => undefined);
});

void listen<number>("badge", (count) => render(count));
// Rust says whether a model check is still on its way: the ring shows it.
void listen<boolean>("badge-checking", (value) => {
  checking = value === true;
  if (!unavailable) render();
});
void listen<null>("badge-unavailable", renderUnavailable);
