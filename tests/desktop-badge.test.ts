import { beforeEach, expect, it, vi } from "vitest";
import { badgeAccessibleName } from "@/shared/suggestions/view-model";
import { El, installDocument } from "./helpers/fake-dom";

// The Mac field badge window (desktop/src/badge.ts) on a fake DOM and a
// recording bridge: the shared round badge face, the grey "No text
// available" badge, dragging and the hover label window.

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

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

it("draws the shared round badge with the count from the shared view model", async () => {
  const { badge, handlers } = await loadBadge();
  expect([...handlers.keys()].sort()).toEqual(["badge", "badge-checking", "badge-unavailable"]);
  const receive = handlers.get("badge")!;
  receive(3);
  expect(badge.getAttribute("data-state")).toBe("count");
  expect(badge.queryAll(".gs-badge-num")[0].textContent).toBe("3");
  expect(badge.dataset.fixes).toBe("3");
  expect(badge.getAttribute("aria-label")).toBe(badgeAccessibleName(3));
  expect(badge.getAttribute("aria-label")).toBe("Open gloss writing suggestions, 3 open");
  receive(0);
  expect(badge.getAttribute("data-state")).toBe("calm");
  expect(badge.queryAll(".gs-badge-mark")).toHaveLength(1);
});

it("shows the checking ring while Rust says a model check is on its way, with the count when there is one", async () => {
  const { badge, handlers } = await loadBadge();
  handlers.get("badge")!(2);
  handlers.get("badge-checking")!(true);
  expect(badge.getAttribute("data-state")).toBe("checking");
  expect(badge.queryAll(".gs-badge-arc").length + badge.queryAll(".gs-badge-ring").length).toBeGreaterThan(0);
  expect(badge.queryAll(".gs-badge-num")[0].textContent).toBe("2");
  handlers.get("badge-checking")!(false);
  expect(badge.getAttribute("data-state")).toBe("count");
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
  handlers.get("badge")!(2);
  expect(badge.getAttribute("data-state")).toBe("count");
  expect(badge.title).toBe("Open gloss writing suggestions");
  fire("click");
  await Promise.resolve();
  expect(calls.map(([command]) => command)).toEqual(["badge_click"]);
});

it("drags the badge instead of opening it when the pointer moves", async () => {
  const { handlers, calls, fire } = await loadBadge();
  handlers.get("badge")!(2);
  fire("pointerdown", { button: 0, screenX: 100, screenY: 100, pointerId: 1 });
  fire("pointerup", { button: 0, screenX: 130, screenY: 92, pointerId: 1 });
  fire("click");
  await Promise.resolve();
  expect(calls).toEqual([["badge_drag", { dx: 30, dy: -8 }]]);
  // A press that barely moves is a click and opens the compact window.
  fire("pointerdown", { button: 0, screenX: 10, screenY: 10, pointerId: 1 });
  fire("pointerup", { button: 0, screenX: 11, screenY: 10, pointerId: 1 });
  fire("click");
  await Promise.resolve();
  expect(calls.map(([command]) => command)).toEqual(["badge_drag", "badge_click"]);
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
