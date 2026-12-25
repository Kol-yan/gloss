import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WAIT_STAYS_MS } from "@/shared/suggestions/badge-wait";
import { badgeAccessibleName } from "@/shared/suggestions/view-model";
import { El, installDocument } from "./helpers/fake-dom";

// The Mac field badge window (desktop/src/badge.ts) on a fake DOM and a
// recording bridge: the shared round badge face, the grey "No text
// available" badge, click versus drag and the hover label window. The drag
// itself is covered in desktop-badge-drag.test.ts.

type Fire = (event: string, payload?: unknown) => void;

async function loadBadge() {
  vi.resetModules();
  installDocument();
  const badge = new El("button") as El & { setPointerCapture: () => void };
  badge.setPointerCapture = () => undefined;
  const listeners = new Map<string, Array<(event?: unknown) => void>>();
  badge.addEventListener = ((event: string, handler: (event?: unknown) => void) => {
    listeners.set(event, [...(listeners.get(event) ?? []), handler]);
  }) as El["addEventListener"];
  const handlers = new Map<string, (payload: unknown) => void>();
  const calls: Array<[string, unknown]> = [];
  vi.doMock("../desktop/src/bridge", () => ({
    byId: () => badge,
    invoke: async (command: string, args?: unknown) => { calls.push([command, args ?? null]); },
    listen: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(() => undefined);
    },
  }));
  await import("../desktop/src/badge");
  const fire: Fire = (event, payload) => (listeners.get(event) ?? []).forEach((handler) => handler(payload));
  return { badge, handlers, calls, fire };
}

afterEach(() => vi.useRealTimers());

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

it("draws the shared round badge with the count from the shared view model", async () => {
  const { badge, handlers } = await loadBadge();
  expect([...handlers.keys()].sort()).toEqual([
    "badge",
    "badge-checking",
    "badge-drag-cancel",
    "badge-drag-reset",
    "badge-field",
    "badge-problem",
    "badge-unavailable",
  ]);
  const receive = handlers.get("badge")!;
  receive({ fixes: 3, hints: 0 });
  expect(badge.getAttribute("data-state")).toBe("count");
  expect(badge.queryAll(".gs-badge-num")[0].textContent).toBe("3");
  expect(badge.dataset.fixes).toBe("3");
  expect(badge.getAttribute("aria-label")).toBe(badgeAccessibleName({ mistakes: 3, hints: 0 }));
  expect(badge.getAttribute("aria-label")).toBe("Open gloss writing suggestions, 3 corrections");
  receive({ fixes: 0, hints: 0 });
  expect(badge.getAttribute("data-state")).toBe("calm");
  expect(badge.queryAll(".gs-badge-mark")).toHaveLength(1);
});

it("stays calm with a dot when only suggestions wait, and never adds them to the red number", async () => {
  const { badge, handlers } = await loadBadge();
  handlers.get("badge")!({ fixes: 0, hints: 2 });
  expect(badge.getAttribute("data-state")).toBe("calm");
  expect(badge.queryAll(".gs-badge-num")).toHaveLength(0);
  expect(badge.queryAll(".gs-badge-hint")).toHaveLength(1);
  expect(badge.getAttribute("aria-label")).toBe("Open gloss writing suggestions, 2 suggestions");
  handlers.get("badge")!({ fixes: 4, hints: 1 });
  expect(badge.queryAll(".gs-badge-num").map((node) => node.textContent)).toEqual(["4"]);
  expect(badge.queryAll(".gs-badge-hint")).toHaveLength(0);
  expect(badge.getAttribute("aria-label")).toBe("Open gloss writing suggestions, 4 corrections and 1 suggestion");
});

it("shows the checking ring while Rust says a model check is on its way, with the count when there is one", async () => {
  vi.useFakeTimers();
  const { badge, handlers } = await loadBadge();
  handlers.get("badge")!({ fixes: 2, hints: 0 });
  handlers.get("badge-checking")!(true);
  expect(badge.getAttribute("data-state")).toBe("checking");
  expect(badge.queryAll(".gs-badge-arc").length + badge.queryAll(".gs-badge-ring").length).toBeGreaterThan(0);
  expect(badge.queryAll(".gs-badge-num")[0].textContent).toBe("2");
  handlers.get("badge-checking")!(false);
  await vi.advanceTimersByTimeAsync(WAIT_STAYS_MS);
  expect(badge.getAttribute("data-state")).toBe("count");
});

it("keeps the same running ring when the count comes in, so it does not jump", async () => {
  vi.useFakeTimers();
  const { badge, handlers } = await loadBadge();
  handlers.get("badge-checking")!(true);
  handlers.get("badge")!({ fixes: 0, hints: 0 });
  const [ring] = badge.queryAll(".gs-badge-arc");
  handlers.get("badge")!({ fixes: 3, hints: 0 });
  handlers.get("badge-problem")!(true);
  expect(badge.queryAll(".gs-badge-arc")).toEqual([ring]);
  expect(badge.queryAll(".gs-badge-arc")[0]).toBe(ring);
  expect(badge.queryAll(".gs-badge-num").map((node) => node.textContent)).toEqual(["3"]);
  expect(badge.queryAll(".gs-badge-mark")).toHaveLength(0);
  expect(badge.queryAll(".gs-badge-problem")).toHaveLength(1);
  expect(ring.getAttribute("style")).toBe("pointer-events: none");
  handlers.get("badge-checking")!(false);
  await vi.advanceTimersByTimeAsync(WAIT_STAYS_MS);
  expect(badge.queryAll(".gs-badge-arc")).toHaveLength(0);
});

it("stops turning at once when the badge moves to another field, whose first check shows at once", async () => {
  vi.useFakeTimers();
  const { badge, handlers } = await loadBadge();
  handlers.get("badge")!({ fixes: 2, hints: 0 });
  handlers.get("badge-checking")!(true);
  expect(badge.getAttribute("data-state")).toBe("checking");
  handlers.get("badge-field")!(null);
  expect(badge.getAttribute("data-state")).toBe("count");
  handlers.get("badge-checking")!(true);
  expect(badge.getAttribute("data-state")).toBe("checking");
});

it("keeps a small dot on the badge while a problem lasts and drops it when the problem is gone", async () => {
  const { badge, handlers } = await loadBadge();
  handlers.get("badge")!({ fixes: 1, hints: 0 });
  expect(badge.queryAll(".gs-badge-problem")).toHaveLength(0);
  handlers.get("badge-problem")!(true);
  expect(badge.queryAll(".gs-badge-problem")).toHaveLength(1);
  expect(badge.dataset.problem).toBe("true");
  expect(badge.queryAll(".gs-badge-num")[0].textContent).toBe("1");
  handlers.get("badge-problem")!(false);
  expect(badge.queryAll(".gs-badge-problem")).toHaveLength(0);
  expect(badge.dataset.problem).toBe("false");
});

it("shows a gray badge that only says No text available where text cannot be read", async () => {
  const { badge, handlers, calls, fire } = await loadBadge();
  handlers.get("badge-unavailable")!(null);
  expect(badge.getAttribute("data-state")).toBe("unavailable");
  expect(badge.getAttribute("aria-label")).toBe("No text available");
  expect(badge.title).toBe("No text available");
  expect(badge.queryAll(".gs-badge-num")).toHaveLength(0);
  fire("click");
  await Promise.resolve();
  expect(calls).toEqual([]);
  // A readable field brings the normal badge back.
  handlers.get("badge")!({ fixes: 2, hints: 0 });
  expect(badge.getAttribute("data-state")).toBe("count");
  expect(badge.title).toBe("Open gloss writing suggestions");
  fire("click");
  await Promise.resolve();
  expect(calls.map(([command]) => command)).toEqual(["badge_click"]);
});

it("a click without movement still opens the suggestions; a moved press starts a drag instead", async () => {
  const { handlers, calls, fire } = await loadBadge();
  handlers.get("badge")!({ fixes: 2, hints: 0 });
  // A press that moves less than the drag threshold is a click.
  fire("pointerdown", { button: 0, screenX: 10, screenY: 10, pointerId: 1 });
  fire("pointermove", { button: 0, screenX: 12, screenY: 11, pointerId: 1 });
  fire("pointerup", { button: 0, screenX: 12, screenY: 11, pointerId: 1 });
  fire("click");
  await Promise.resolve();
  expect(calls).toEqual([["badge_click", null]]);
  // A press that moves further asks Rust to start a drag and opens nothing.
  fire("pointerdown", { button: 0, screenX: 100, screenY: 100, pointerId: 1 });
  fire("pointermove", { button: 0, screenX: 130, screenY: 92, pointerId: 1 });
  fire("pointerup", { button: 0, screenX: 130, screenY: 92, pointerId: 1 });
  fire("click");
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
  expect(calls.map(([command]) => command)).toEqual(["badge_click", "badge_drag_begin"]);
  // Only the main button drags; the next plain click opens again.
  fire("pointerdown", { button: 2, screenX: 10, screenY: 10, pointerId: 1 });
  fire("pointermove", { button: 2, screenX: 60, screenY: 10, pointerId: 1 });
  fire("pointerdown", { button: 0, screenX: 10, screenY: 10, pointerId: 1 });
  fire("pointerup", { button: 0, screenX: 10, screenY: 10, pointerId: 1 });
  fire("click");
  await Promise.resolve();
  expect(calls.map(([command]) => command)).toEqual(["badge_click", "badge_drag_begin", "badge_click"]);
});

it("grows the gray badge window for its hover label and shrinks it back", async () => {
  const { handlers, calls, fire } = await loadBadge();
  fire("mouseenter");
  // A readable field's badge shows no label.
  expect(calls).toEqual([]);
  handlers.get("badge-unavailable")!(null);
  fire("mouseenter");
  fire("mouseleave");
  await Promise.resolve();
  expect(calls).toEqual([["badge_tip", { show: true }], ["badge_tip", { show: false }]]);
});
