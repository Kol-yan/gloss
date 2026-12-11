import { expect, it, vi } from "vitest";
import { BadgeDrag, type DragLayout, type DragView } from "../desktop/src/badge-drag";
import { El, installDocument } from "./helpers/fake-dom";

// Deterministic checks of the Mac badge's click queue and drag threshold.
// Real pointer delivery in Chromium is covered by
// desktop-badge-click-browser.test.ts, which is the behavioural regression.

const LAYOUT: DragLayout = {
  area: { x: 0, y: 0, width: 400, height: 300 },
  home: { x: 26, y: 6, width: 28, height: 28 },
  anchors: [{ spot: "bottom-right", x: 300, y: 230, width: 28, height: 28 }],
  snapRadius: 44,
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A drag whose glide to the anchor finishes only when `landed()` is called. */
function queueHarness(options: { onQueued?: () => void } = {}) {
  let finishGlide: () => void = () => undefined;
  const view: DragView = { open: () => undefined, move: () => undefined, land: () => undefined, close: () => undefined };
  const queued: string[] = [];
  const drag = new BadgeDrag(
    { begin: async () => LAYOUT, release: async () => null, finish: async () => undefined },
    view,
    () => new Promise<void>((resolve) => { finishGlide = resolve; }),
    undefined,
    () => {
      queued.push("open");
      options.onQueued?.();
    },
  );
  const dragTo = async (to: { x: number; y: number }) => {
    drag.press({ x: 40, y: 20 });
    drag.move({ x: 60, y: 40 });
    await wait(0);
    drag.release(to);
  };
  return { drag, queued, dragTo, landed: () => finishGlide() };
}

it("a press that wobbles 5 points is a click on the Mac badge, not a drag", async () => {
  vi.resetModules();
  installDocument();
  const doc = globalThis.document as unknown as Record<string, unknown>;
  const classes = (): object => ({ add: () => undefined, remove: () => undefined, toggle: () => undefined, contains: () => false });
  doc.createElement = (tag: string) => Object.assign(new El(tag), { style: {}, classList: classes() });
  doc.createElementNS = (_ns: string, tag: string) => Object.assign(new El(tag), { style: {}, classList: classes() });
  doc.body = Object.assign(new El("body"), { classList: classes(), prepend: () => undefined });
  const badge = Object.assign(new El("button"), { style: {}, classList: classes(), setPointerCapture: () => undefined });
  const handlers = new Map<string, (payload: unknown) => void>();
  const calls: string[] = [];
  vi.doMock("../desktop/src/bridge", () => ({
    byId: () => badge,
    invoke: async (command: string) => {
      calls.push(command);
      return command === "badge_drag_begin" ? LAYOUT : null;
    },
    listen: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(() => undefined);
    },
  }));
  await import("../desktop/src/badge");
  const dispatch = (type: string, payload: object) => {
    for (const listener of badge.listeners.get(type) ?? []) (listener as unknown as (p: unknown) => void)(payload);
  };
  handlers.get("badge")!(2);
  dispatch("pointerdown", { button: 0, screenX: 40, screenY: 20, pointerId: 1 });
  dispatch("pointermove", { button: 0, screenX: 45, screenY: 20, pointerId: 1 });
  dispatch("pointerup", { button: 0, screenX: 45, screenY: 20, pointerId: 1 });
  dispatch("click", {});
  await wait(0);
  expect(calls).not.toContain("badge_drag_begin");
  expect(calls.filter((command) => command === "badge_click")).toHaveLength(1);
});

it("a click during the glide back is queued and opens exactly once after landing", async () => {
  const { drag, queued, dragTo, landed } = queueHarness();
  await dragTo({ x: 300, y: 230 });
  // The browser's click after the drag belongs to the drag: it does not queue.
  expect(drag.takeClick()).toBe(false);
  drag.press({ x: 300, y: 230 });
  expect(drag.takeClick()).toBe(false);
  expect(queued).toEqual([]);
  landed();
  await wait(0);
  expect(queued).toEqual(["open"]);
  // After landing, a plain press and release (the click follows the release) opens by itself, once.
  drag.press({ x: 300, y: 230 });
  drag.release({ x: 300, y: 230 });
  expect(drag.takeClick()).toBe(true);
  expect(queued).toEqual(["open"]);
});

it("a stale press followed by a fresh press still opens on click", async () => {
  const { drag } = queueHarness();
  drag.press({ x: 40, y: 20 });
  // The first press lost its release (badge hidden, pointer left the window):
  // a fresh press starts over instead of sticking in the old press.
  drag.press({ x: 42, y: 22 });
  drag.release({ x: 44, y: 22 });
  expect(drag.takeClick()).toBe(true);
});

it("Escape during the glide drops a queued click", async () => {
  const { drag, queued, dragTo, landed } = queueHarness();
  await dragTo({ x: 300, y: 230 });
  drag.press({ x: 300, y: 230 });
  expect(drag.takeClick()).toBe(false);
  drag.cancel();
  landed();
  await wait(0);
  expect(queued).toEqual([]);
});

it("a reset during the glide drops a queued click", async () => {
  const { drag, queued, dragTo, landed } = queueHarness();
  await dragTo({ x: 300, y: 230 });
  drag.press({ x: 300, y: 230 });
  expect(drag.takeClick()).toBe(false);
  drag.reset();
  landed();
  await wait(0);
  expect(queued).toEqual([]);
});
