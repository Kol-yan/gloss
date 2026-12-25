// The Mac field badge window. It draws the same round badge the browser
// extension shows (shared badge face): the round logo when there is no mistake,
// with a blue dot while a suggestion waits, a red ring with the number of
// mistakes, and a gray badge that only says "No text available" where an app
// does not let gloss read its text. The window itself never takes focus (see tauri.conf.json).
import { byId, invoke, listen } from "./bridge";
import type { StatusLineModel } from "../../src/shared/suggestions/ui/status-line";
import { NO_TEXT_LABEL } from "../../src/shared/suggestions/ui/badge";
import { BadgeWait } from "../../src/shared/suggestions/badge-wait";
import { renderMacBadge } from "./badge-view";
import { windowStatus, type ProblemView } from "./status-view";
import { BadgeDrag, type DragLayout, type DragView, type Frame, type Point } from "./badge-drag";

const badge = byId<HTMLButtonElement>("badge");
/** The open rows as Rust counts them: mistakes, and everything else. */
type OpenRows = { fixes: number; hints: number };

let unavailable = false;
let fixes = 0;
let hints = 0;
// Typing starts and ends many short waits; the shared rule keeps the ring calm.
const wait = new BadgeWait(
  { set: (run, ms) => setTimeout(run, ms), clear: (timer) => clearTimeout(timer as number), now: () => Date.now() },
  () => {
    if (!unavailable) render();
  },
);
let problem: boolean | StatusLineModel = false;

// The system tooltip does not show while another app is frontmost, so the
// badge draws its own hover label inside the panel: "No text available" on
// the gray badge, and the problem ("AI paused") while one lasts.
const tip = document.createElement("span");
tip.className = "badge-tip";
tip.hidden = true;
tip.textContent = NO_TEXT_LABEL;
badge.append(tip);

badge.addEventListener("mouseenter", () => {
  if (unavailable || typeof problem === "object") {
    tip.hidden = false;
    void invoke("badge_tip", { show: true }).catch(() => undefined);
  }
});

function hideTip(): void {
  if (tip.hidden) return;
  tip.hidden = true;
  void invoke("badge_tip", { show: false }).catch(() => undefined);
}

badge.addEventListener("mouseleave", hideTip);

// Badge drag: pressing the badge and moving the pointer drags it to one of
// the anchor points Rust sends (see badge-drag.ts); Rust saves the chosen
// point per app. A press that barely moves stays a click.
let dots: HTMLElement | null = null;

function placeBadge(at: Point): void {
  badge.style.left = `${at.x}px`;
  badge.style.top = `${at.y}px`;
  badge.style.right = "auto";
}

function dotLayer(): HTMLElement {
  if (!dots) {
    dots = document.createElement("div");
    dots.className = "badge-anchors";
    dots.setAttribute("aria-hidden", "true");
    // First in the page, so the badge is drawn above the dots.
    document.body.prepend(dots);
  }
  return dots;
}

const dragView: DragView = {
  open(layout: DragLayout, at: Point) {
    const layer = dotLayer();
    layer.replaceChildren(
      ...layout.anchors.map((anchor) => {
        const dot = document.createElement("span");
        dot.className = "badge-anchor";
        dot.dataset.spot = anchor.spot;
        dot.style.left = `${anchor.x - layout.area.x + anchor.width / 2}px`;
        dot.style.top = `${anchor.y - layout.area.y + anchor.height / 2}px`;
        return dot;
      }),
    );
    layer.hidden = false;
    tip.hidden = true;
    document.body.classList.add("dragging");
    placeBadge(at);
  },
  move(at: Point, near: number) {
    placeBadge(at);
    Array.from(dotLayer().children).forEach((dot, index) => dot.classList.toggle("near", index === near));
  },
  land(at: Point, ms: number) {
    dotLayer().hidden = true;
    badge.style.transitionDuration = `${ms}ms`;
    badge.classList.add("landing");
    placeBadge(at);
  },
  close() {
    document.body.classList.remove("dragging");
    badge.classList.remove("landing");
    badge.style.transitionDuration = "";
    badge.style.left = "";
    badge.style.top = "";
    badge.style.right = "";
    if (dots) {
      dots.replaceChildren();
      dots.hidden = true;
    }
  },
};

// Local to this window: a press must move this far before it is a drag, so a
// small wobble of the hand stays a click (the browser extension keeps the
// shared threshold). A deliberate drag moves much further than this.
const MAC_DRAG_THRESHOLD = 8;

function openSuggestions(): void {
  void invoke("badge_click").catch(() => undefined);
}

const drag = new BadgeDrag(
  {
    begin: () => invoke<DragLayout | null>("badge_drag_begin"),
    release: (center: Point, cancel: boolean) =>
      invoke<Frame | null>("badge_drag_release", { x: center.x, y: center.y, cancel }),
    finish: () => invoke("badge_drag_finish"),
  },
  dragView,
  (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  MAC_DRAG_THRESHOLD,
  // A click that came while the badge glided back opens once it has landed,
  // unless the badge became unreadable meanwhile.
  () => {
    if (!unavailable) openSuggestions();
  },
);

function screenPoint(event: PointerEvent): Point {
  return { x: event.screenX, y: event.screenY };
}

badge.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  drag.press(screenPoint(event));
  try {
    badge.setPointerCapture(event.pointerId);
  } catch {
    // Capture is a convenience: without it the drag still ends on release.
  }
});

badge.addEventListener("pointermove", (event) => drag.move(screenPoint(event)));
badge.addEventListener("pointerup", (event) => drag.release(screenPoint(event)));
badge.addEventListener("pointercancel", () => drag.cancel());

function render(open?: OpenRows) {
  unavailable = false;
  if (open) ({ fixes, hints } = open);
  if (typeof problem === "object") tip.textContent = problem.text;
  else if (!tip.hidden) hideTip();
  renderMacBadge(badge, { fixes, hints, checking: wait.spinning, problem }, tip);
}

// The app gives no text to read: a gray badge whose only text is the label
// shown on hover. Clicking it opens nothing.
function renderUnavailable() {
  unavailable = true;
  tip.textContent = NO_TEXT_LABEL;
  // A click that waited for a glide must not open once the badge is readable again.
  drag.dropQueuedClick();
  renderMacBadge(badge, { unavailable: true }, tip);
}

// A keyboard activation (Enter or Space on the focused button) has detail 0.
badge.addEventListener("click", (event) => {
  if (!drag.takeClick(event?.detail === 0)) return;
  if (unavailable) return;
  openSuggestions();
});

void listen<OpenRows>("badge", (open) => render(open));
// Rust says whether a model check is still on its way: the ring shows it.
void listen<boolean>("badge-checking", (value) => {
  const before = wait.spinning;
  wait.update(value === true);
  if (!unavailable && wait.spinning !== before) render();
});
// Another field: its first check shows at once.
void listen<null>("badge-field", () => {
  const before = wait.spinning;
  wait.reset();
  if (before && !unavailable) render();
});
// A pause or a lasting problem: the dot stays on the ring until it is gone,
// and the badge says in words what it is.
void listen<boolean | ProblemView>("badge-problem", (value) => {
  // Without the provider's name, so the words fit the hover label.
  problem = typeof value === "object" && value !== null
    ? windowStatus({ ...value, problem: value.problem && { ...value.problem, provider: null } }) ?? true
    : value === true;
  if (!unavailable) render();
});
void listen<null>("badge-unavailable", renderUnavailable);
// Escape during a drag (watched by Rust: the badge never takes the keyboard).
void listen<null>("badge-drag-cancel", () => drag.cancel());
// Rust ended the drag itself, for example because the badge was hidden.
void listen<null>("badge-drag-reset", () => drag.reset());
