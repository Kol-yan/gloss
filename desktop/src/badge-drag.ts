// Dragging the Mac field badge to an anchor point. A press that moves more
// than the drag threshold starts a drag: Rust grows the badge window over
// the field's window and sends the anchor points, the page draws them as
// small dots and moves the badge under the pointer. On release Rust picks
// the anchor (or sends the badge back), the badge glides there and the
// window shrinks again. A press that barely moves stays a click.
//
// Pure state over an injected bridge, view and timer, so tests can drive a
// whole drag without a window. All frames are in screen points (top-left
// origin), the same space Rust works in; the view gets page points.
import { BADGE_DRAG_THRESHOLD, badgeDragDelta } from "../../src/shared/suggestions/ui/badge";

export type Point = { x: number; y: number };
export type Frame = { x: number; y: number; width: number; height: number };
export type DragAnchor = Frame & { spot: string };
/** What Rust sends when a drag starts (`badge_drag_begin`). */
export type DragLayout = { area: Frame; home: Frame; anchors: DragAnchor[]; snapRadius: number };

/** How long the badge glides to its anchor after a release, in ms. */
export const SNAP_MS = 160;

export type DragView = {
  /** The window now covers `layout.area`: draw the dots, badge top-left at `at`. */
  open(layout: DragLayout, at: Point): void;
  /** Badge top-left to `at`; `near` is the dot that would catch it, or -1. */
  move(at: Point, near: number): void;
  /** The dots go; the badge glides to `at` over `ms`. */
  land(at: Point, ms: number): void;
  /** Back to the normal badge layout. */
  close(): void;
};

export type DragBridge = {
  begin(): Promise<DragLayout | null | undefined>;
  release(center: Point, cancel: boolean): Promise<Frame | null | undefined>;
  finish(): Promise<unknown>;
};

type Phase = "idle" | "pressed" | "starting" | "dragging" | "landing";

export function centerOf(frame: Frame): Point {
  return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
}

/** The anchor that would catch a badge centred at `center`: the nearest one
 * within the snap radius, the earlier one on a tie; -1 when none. Rust makes
 * the same choice on release. */
export function nearestAnchor(layout: DragLayout, center: Point): number {
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  layout.anchors.forEach((anchor, index) => {
    const middle = centerOf(anchor);
    const distance = Math.hypot(middle.x - center.x, middle.y - center.y);
    if (distance <= layout.snapRadius && distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

/** The badge moved by the pointer since the press. */
export function draggedFrame(home: Frame, start: Point, now: Point): Frame {
  return { ...home, x: home.x + now.x - start.x, y: home.y + now.y - start.y };
}

function usableLayout(layout: DragLayout | null | undefined): layout is DragLayout {
  return Boolean(layout && layout.area && layout.home && Array.isArray(layout.anchors) && layout.anchors.length > 0);
}

export class BadgeDrag {
  private phase: Phase = "idle";
  private start: Point | null = null;
  private last: Point | null = null;
  private layout: DragLayout | null = null;
  private pending: { cancel: boolean } | null = null;
  private suppressClick = false;
  // A click that may wait for the glide back to its anchor: it follows a press
  // made during the glide, or it is a keyboard activation.
  private queuedClick = false;
  private pressedDuringLanding = false;

  /**
   * @param onQueuedClick runs once after the landing when a fresh click
   *   arrived during it; a cancel, a reset or a hidden badge drops it.
   */
  constructor(
    private readonly bridge: DragBridge,
    private readonly view: DragView,
    private readonly wait: (ms: number) => Promise<void>,
    private readonly threshold = BADGE_DRAG_THRESHOLD,
    private readonly onQueuedClick: () => void = () => undefined,
  ) {}

  /** True from the moment a press became a drag until the badge landed. */
  get active(): boolean {
    return this.phase === "starting" || this.phase === "dragging" || this.phase === "landing";
  }

  press(point: Point): void {
    // A new press always ends the suppression of the previous drag's click,
    // even when it arrives during the glide back.
    if (this.phase === "landing") {
      this.suppressClick = false;
      this.pressedDuringLanding = true;
      return;
    }
    // A press still marked pressed has lost its release (the badge was hidden
    // or the pointer left the window): a fresh press starts over from here.
    if (this.phase !== "idle" && this.phase !== "pressed") return;
    this.suppressClick = false;
    this.phase = "pressed";
    this.start = point;
    this.last = point;
  }

  move(point: Point): void {
    if (!this.start || this.phase === "idle" || this.phase === "landing") return;
    this.last = point;
    if (this.phase === "pressed") {
      if (!badgeDragDelta(this.start, point, this.threshold)) return;
      this.phase = "starting";
      this.suppressClick = true;
      void this.begin();
      return;
    }
    if (this.phase === "dragging") this.follow();
  }

  release(point?: Point): void {
    if (point && this.start) this.last = point;
    if (this.phase === "pressed") {
      // A click: the click event that follows opens the suggestions.
      this.toIdle();
    } else if (this.phase === "starting") {
      // A late pointerup must not clear an Escape that already arrived.
      this.pending ??= { cancel: false };
    } else if (this.phase === "dragging") {
      void this.drop(false);
    }
  }

  /** Escape or a cancelled pointer: the badge goes back where it was. */
  cancel(): void {
    if (this.phase === "pressed") {
      this.toIdle();
      this.suppressClick = true;
    } else if (this.phase === "starting") {
      this.pending = { cancel: true };
    } else if (this.phase === "dragging") {
      void this.drop(true);
    } else if (this.phase === "landing") {
      // Escape during the glide drops a click that waited for it.
      this.dropQueuedClick();
    }
  }

  /** The badge can no longer be read or was cancelled: a click that waited for
   * the glide is dropped, and so is a press made during it. */
  dropQueuedClick(): void {
    this.queuedClick = false;
    this.pressedDuringLanding = false;
  }

  /** Rust ended the drag on its own (the badge was hidden). */
  reset(): void {
    if (this.phase === "dragging" || this.phase === "landing") this.view.close();
    this.toIdle();
  }

  /** Whether the click that follows a press opens the suggestions: never the
   * click that ends a drag (a keyboard activation is not that click), and
   * never while one runs. A click that follows a press during the glide back,
   * or a keyboard activation, is queued and opens once the badge has landed. */
  takeClick(keyboard = false): boolean {
    if (!keyboard && this.suppressClick) {
      this.suppressClick = false;
      return false;
    }
    if (this.phase === "landing") {
      if (keyboard || this.pressedDuringLanding) this.queuedClick = true;
      this.pressedDuringLanding = false;
      return false;
    }
    return this.phase === "idle";
  }

  private toIdle(): void {
    this.phase = "idle";
    this.start = null;
    this.last = null;
    this.layout = null;
    this.pending = null;
    this.queuedClick = false;
    this.pressedDuringLanding = false;
  }

  private current(): Frame | null {
    if (!this.layout || !this.start || !this.last) return null;
    return draggedFrame(this.layout.home, this.start, this.last);
  }

  private page(frame: Frame): Point {
    const area = this.layout?.area ?? { x: 0, y: 0 };
    return { x: frame.x - area.x, y: frame.y - area.y };
  }

  private follow(): void {
    const frame = this.current();
    if (!frame || !this.layout) return;
    this.view.move(this.page(frame), nearestAnchor(this.layout, centerOf(frame)));
  }

  private async begin(): Promise<void> {
    let layout: DragLayout | null | undefined = null;
    try {
      layout = await this.bridge.begin();
    } catch {
      layout = null;
    }
    if (this.phase !== "starting") return;
    if (!usableLayout(layout)) {
      // Nothing to drag to: the badge stays and the press opens nothing.
      this.toIdle();
      return;
    }
    this.layout = layout;
    this.phase = "dragging";
    this.view.open(layout, this.page(layout.home));
    this.follow();
    const pending = this.pending;
    this.pending = null;
    if (pending) await this.drop(pending.cancel);
  }

  private async drop(cancel: boolean): Promise<void> {
    const layout = this.layout;
    const frame = this.current();
    if (!layout || !frame) {
      this.reset();
      return;
    }
    this.phase = "landing";
    let landing: Frame | null | undefined = null;
    try {
      landing = await this.bridge.release(centerOf(frame), cancel);
    } catch {
      landing = null;
    }
    if (this.phase !== "landing") return;
    this.view.land(this.page(landing ?? layout.home), SNAP_MS);
    await this.wait(SNAP_MS);
    if (this.phase !== "landing") return;
    try {
      await this.bridge.finish();
    } catch {
      // The window falls back to its normal size at the next placement.
    }
    if (this.phase !== "landing") return;
    this.view.close();
    const queued = this.queuedClick;
    this.toIdle();
    if (queued) this.onQueuedClick();
  }
}
