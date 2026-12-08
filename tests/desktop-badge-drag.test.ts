import { expect, it } from "vitest";
import {
  BadgeDrag,
  SNAP_MS,
  centerOf,
  draggedFrame,
  nearestAnchor,
  type DragLayout,
  type DragView,
  type Frame,
  type Point,
} from "../desktop/src/badge-drag";
import { BADGE_DRAG_THRESHOLD } from "@/shared/suggestions/ui/badge";

// The Mac badge drag on the page side (desktop/src/badge-drag.ts), driven
// with a recording bridge and view: a press that barely moves stays a
// click, a longer move drags the badge to the anchor Rust picks, Escape
// sends it back, and a press with nothing to drag to opens nothing.

const dot = (x: number, y: number): Frame => ({ x, y, width: 28, height: 28 });

// The recorded chat field (tests/fixtures/badge-place/chat-multiline.json):
// the badge sits beside the field's right edge, the window is the drag area.
const LAYOUT: DragLayout = {
  area: { x: 156, y: 60, width: 1200, height: 860 },
  home: dot(1110, 808),
  anchors: [
    { spot: "field-right", ...dot(1110, 758) },
    { spot: "field-bottom-right", ...dot(1110, 808) },
    { spot: "window-bottom-right", ...dot(1316, 880) },
    { spot: "window-top-left", ...dot(168, 72) },
  ],
  snapRadius: 44,
};

type Step = [string, ...unknown[]];

function harness(layout: DragLayout | null = LAYOUT, landing?: (center: Point, cancel: boolean) => Frame | null) {
  const steps: Step[] = [];
  const view: DragView = {
    open: (shown, at) => steps.push(["open", shown.anchors.length, at]),
    move: (at, near) => steps.push(["move", at, near]),
    land: (at, ms) => steps.push(["land", at, ms]),
    close: () => steps.push(["close"]),
  };
  const drag = new BadgeDrag(
    {
      begin: async () => {
        steps.push(["begin"]);
        return layout;
      },
      release: async (center, cancel) => {
        steps.push(["release", center, cancel]);
        return landing ? landing(center, cancel) : null;
      },
      finish: async () => {
        steps.push(["finish"]);
      },
    },
    view,
    async (ms) => {
      steps.push(["wait", ms]);
    },
  );
  return { drag, steps };
}

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
};

it("keeps a press that barely moves a click", async () => {
  const { drag, steps } = harness();
  drag.press({ x: 500, y: 500 });
  drag.move({ x: 500 + BADGE_DRAG_THRESHOLD - 1, y: 502 });
  drag.release({ x: 500 + BADGE_DRAG_THRESHOLD - 1, y: 502 });
  await settle();
  expect(steps).toEqual([]);
  expect(drag.active).toBe(false);
  expect(drag.takeClick()).toBe(true);
});

it("starts a drag past the threshold, shows the anchors and marks the one that would catch the badge", async () => {
  const { drag, steps } = harness();
  drag.press({ x: 1124, y: 822 });
  drag.move({ x: 1124, y: 822 + BADGE_DRAG_THRESHOLD });
  expect(drag.active).toBe(true);
  await settle();
  // The window now covers the area: page points are screen points minus its corner.
  expect(steps[0]).toEqual(["begin"]);
  expect(steps[1]).toEqual(["open", 4, { x: 1110 - 156, y: 808 - 60 }]);
  expect(steps[2]).toEqual(["move", { x: 954, y: 752 }, 1]);
  // Towards the window corner: the badge follows the pointer and that dot lights up.
  drag.move({ x: 1124 + 200, y: 822 + 70 });
  expect(steps.at(-1)).toEqual(["move", { x: 1310 - 156, y: 878 - 60 }, 2]);
  // Far from every anchor: no dot is marked.
  drag.move({ x: 700, y: 400 });
  expect(steps.at(-1)?.[2]).toBe(-1);
});

it("snaps to the anchor Rust picks, glides there and shrinks the window afterwards", async () => {
  const { drag, steps } = harness(LAYOUT, () => dot(1316, 880));
  drag.press({ x: 1124, y: 822 });
  drag.move({ x: 1324, y: 892 });
  await settle();
  drag.release({ x: 1324, y: 892 });
  await settle();
  const tail = steps.slice(steps.findIndex(([name]) => name === "release"));
  // The release sends the dragged badge's centre in screen points.
  expect(tail).toEqual([
    ["release", { x: 1324, y: 892 }, false],
    ["land", { x: 1316 - 156, y: 880 - 60 }, SNAP_MS],
    ["wait", SNAP_MS],
    ["finish"],
    ["close"],
  ]);
  expect(drag.active).toBe(false);
  // The click that follows the drag's release opens nothing.
  expect(drag.takeClick()).toBe(false);
  // The next plain press is a click again.
  drag.press({ x: 10, y: 10 });
  drag.release({ x: 10, y: 10 });
  expect(drag.takeClick()).toBe(true);
});

it("returns the badge home when the release is far from every anchor", async () => {
  const { drag, steps } = harness(LAYOUT, () => null);
  drag.press({ x: 1124, y: 822 });
  drag.move({ x: 700, y: 400 });
  await settle();
  drag.release({ x: 700, y: 400 });
  await settle();
  expect(steps.find(([name]) => name === "land")).toEqual(["land", { x: 1110 - 156, y: 808 - 60 }, SNAP_MS]);
  expect(steps.at(-1)).toEqual(["close"]);
});

it("cancels a drag with Escape: the badge goes back and nothing is saved", async () => {
  const { drag, steps } = harness(LAYOUT, (_center, cancel) => (cancel ? dot(1110, 808) : dot(168, 72)));
  drag.press({ x: 1124, y: 822 });
  drag.move({ x: 190, y: 90 });
  await settle();
  drag.cancel();
  await settle();
  expect(steps.find(([name]) => name === "release")?.[2]).toBe(true);
  expect(steps.find(([name]) => name === "land")).toEqual(["land", { x: 1110 - 156, y: 808 - 60 }, SNAP_MS]);
  // A late pointerup after the cancel changes nothing.
  drag.release({ x: 190, y: 90 });
  await settle();
  expect(steps.filter(([name]) => name === "release")).toHaveLength(1);
});

for (const order of ["cancel-first", "release-first"] as const) {
  it(`cancels a drag that has not opened yet: Escape wins over the late pointerup (${order})`, async () => {
    // The bridge hangs in `begin` while the pointer is already up and Escape
    // is down: whichever of cancel/release comes first, the badge must go
    // back home and nothing may be saved.
    const steps: Step[] = [];
    const saved: Point[] = [];
    let resolveBegin!: (layout: DragLayout | null) => void;
    const view: DragView = {
      open: (shown, at) => steps.push(["open", shown.anchors.length, at]),
      move: (at, near) => steps.push(["move", at, near]),
      land: (at, ms) => steps.push(["land", at, ms]),
      close: () => steps.push(["close"]),
    };
    const drag = new BadgeDrag(
      {
        begin: () =>
          new Promise<DragLayout | null>((resolve) => {
            resolveBegin = resolve;
          }),
        release: async (center, cancel) => {
          steps.push(["release", center, cancel]);
          if (!cancel) saved.push(center);
          return cancel ? dot(1110, 808) : dot(1316, 880);
        },
        finish: async () => {
          steps.push(["finish"]);
        },
      },
      view,
      async (ms) => {
        steps.push(["wait", ms]);
      },
    );
    drag.press({ x: 1124, y: 822 });
    drag.move({ x: 1324, y: 892 });
    expect(drag.active).toBe(true);
    if (order === "cancel-first") {
      drag.cancel();
      drag.release({ x: 1324, y: 892 });
    } else {
      drag.release({ x: 1324, y: 892 });
      drag.cancel();
    }
    resolveBegin(LAYOUT);
    await settle();
    // Exactly one release, cancelled: the dragged badge centre in screen points.
    expect(steps.filter(([name]) => name === "release")).toEqual([["release", { x: 1324, y: 892 }, true]]);
    expect(saved).toEqual([]);
    expect(steps.find(([name]) => name === "land")).toEqual(["land", { x: 1110 - 156, y: 808 - 60 }, SNAP_MS]);
    expect(steps.filter(([name]) => name === "finish")).toHaveLength(1);
    expect(steps.filter(([name]) => name === "close")).toHaveLength(1);
    expect(drag.active).toBe(false);
    // A repeated pointerup after the cancel starts nothing new.
    drag.release({ x: 1324, y: 892 });
    await settle();
    expect(steps.filter(([name]) => name === "release")).toHaveLength(1);
    // The click that follows the cancelled drag opens nothing ...
    expect(drag.takeClick()).toBe(false);
    // ... but the next plain press is a click again.
    drag.press({ x: 10, y: 10 });
    drag.release({ x: 10, y: 10 });
    expect(drag.takeClick()).toBe(true);
  });
}

it("opens nothing when there is nowhere to drag to", async () => {
  const { drag, steps } = harness(null);
  drag.press({ x: 100, y: 100 });
  drag.move({ x: 130, y: 100 });
  await settle();
  drag.release({ x: 130, y: 100 });
  await settle();
  expect(steps).toEqual([["begin"]]);
  expect(drag.active).toBe(false);
  expect(drag.takeClick()).toBe(false);
});

it("finishes a release that came before the anchors arrived", async () => {
  const { drag, steps } = harness(LAYOUT, () => dot(1110, 758));
  drag.press({ x: 1124, y: 822 });
  drag.move({ x: 1124, y: 772 });
  drag.release({ x: 1124, y: 772 });
  await settle();
  expect(steps.map(([name]) => name)).toEqual(["begin", "open", "move", "release", "land", "wait", "finish", "close"]);
  expect(steps.find(([name]) => name === "release")).toEqual(["release", { x: 1124, y: 772 }, false]);
});

it("drops the drag state when Rust ends the drag itself", async () => {
  const { drag, steps } = harness();
  drag.press({ x: 1124, y: 822 });
  drag.move({ x: 1124, y: 772 });
  await settle();
  drag.reset();
  expect(steps.at(-1)).toEqual(["close"]);
  expect(drag.active).toBe(false);
  drag.move({ x: 1000, y: 700 });
  drag.release({ x: 1000, y: 700 });
  await settle();
  expect(steps.some(([name]) => name === "release")).toBe(false);
});

it("measures the dragged badge and the nearest anchor the same way Rust does", () => {
  expect(centerOf(dot(1110, 808))).toEqual({ x: 1124, y: 822 });
  expect(draggedFrame(dot(1110, 808), { x: 0, y: 0 }, { x: -10, y: 5 })).toEqual(dot(1100, 813));
  // Exactly on the radius still catches; the earlier anchor wins a tie.
  expect(nearestAnchor(LAYOUT, { x: 1124 + 44, y: 772 })).toBe(0);
  expect(nearestAnchor(LAYOUT, { x: 1124 + 45, y: 772 })).toBe(-1);
  expect(nearestAnchor(LAYOUT, { x: 1124, y: 797 })).toBe(0);
});
