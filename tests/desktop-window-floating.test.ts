import { beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { El, installDocument } from "./helpers/fake-dom";

// Floating windows (badge, card, compact, badge-path panel) must appear
// without activating gloss: on macOS through `show_floating_without_activation`
// (`orderFrontRegardless`, never Tao `show()` / `set_focus` / `activate`).
// The explicit-check panel (hotkey, menu) keeps the old behaviour: `show`
// plus `set_focus` on the main thread, without activation policy changes.
// The settings and dictation windows keep their old behaviour.

const TAURI_DIR = join(__dirname, "../desktop/src-tauri/src");

function windowsRs(): string {
  return readFileSync(join(TAURI_DIR, "windows.rs"), "utf8");
}

function bodyOf(source: string, fnName: string): string {
  const match = new RegExp(`fn ${fnName}(<[^>]*>)?\\(`).exec(source);
  expect(match, fnName).not.toBeNull();
  const start = match!.index;
  const end = source.indexOf("\n}\n", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

it("routes every focus-free floating show through the non-activating helper", () => {
  const source = windowsRs();
  for (const fnName of ["show_card", "show_compact", "show_badge", "show_unavailable_badge"]) {
    const body = bodyOf(source, fnName);
    expect(body, fnName).toContain("show_floating_without_activation");
    expect(body, fnName).not.toContain("window.show()");
    expect(body, fnName).not.toContain("set_focus");
    expect(body, fnName).not.toContain("activate");
    expect(body, fnName).not.toContain("ActivationPolicy");
  }
});

it("shows the explicit-check panel with focus, the badge-path panel without", () => {
  const source = windowsRs();
  const body = bodyOf(source, "show_panel");
  expect(body).toContain("PanelFocus::Keep => show_floating_without_activation(app, PANEL)");
  expect(body).toContain("PanelFocus::Take => show_panel_with_focus(app, None)");
  expect(body).toContain("PanelFocus::BrowserNotice(generation) => show_panel_with_focus(app, Some(generation))");
  const take = bodyOf(source, "show_panel_with_focus");
  expect(take).toMatch(/if MainThreadMarker::new\(\).is_some\(\)\s*\{\s*order_panel_with_focus\(&window, browser_notice\)/u);
  expect(take).toContain("run_on_main_thread(move || order_panel_with_focus(&window, browser_notice))");
  const order = bodyOf(source, "order_panel_with_focus");
  expect(order).toContain("browser_notice_is_current(&state, generation)");
  expect(order).toContain("None => browser_allows_window_order(window, PANEL)");
  expect(order).toMatch(/if !can_order\s*\{\s*return;\s*\}/u);
  expect(order.indexOf("browser_allows_window_order")).toBeLessThan(order.indexOf("window.show()"));
  expect(order).toMatch(/window\.show\(\);\s*make_non_activating_for_focused_panel\(window\);\s*let _ = window\.set_focus\(\)/u);
  expect(take + order).not.toContain("ActivationPolicy");
  expect(take + order).not.toContain("activate");
});

function checkRs(): string {
  return readFileSync(join(TAURI_DIR, "check.rs"), "utf8");
}

it("routes hotkey/menu panel shows and notices to Take, badge-path shows to Keep", () => {
  const source = checkRs();
  const openField = bodyOf(source, "open_field");
  expect(openField).toContain("windows::show_panel(&app, windows::PanelFocus::Keep)");
  expect(openField.match(/notice_with_focus\([\s\S]*?windows::PanelFocus::Keep,\s*\)/gu)).toHaveLength(2);
  expect(openField).not.toMatch(/\bnotice\(/u);
  expect(openField).not.toContain("PanelFocus::Take");
  const runFn = source.slice(source.indexOf("fn run(app: AppHandle"), source.indexOf("pub fn notice"));
  expect(runFn).toContain("windows::show_panel(&app, windows::PanelFocus::Take)");
  expect(runFn).not.toContain("PanelFocus::Keep");
  const noticeBody = bodyOf(source, "notice");
  expect(noticeBody).toContain("PanelFocus::Take");
  expect(noticeBody).toContain("notice_with_focus");
  const keepBody = bodyOf(source, "notice_with_focus");
  expect(keepBody).toContain("show_panel(app, focus)");
});

it("keeps the settings window on its activating show", () => {
  expect(bodyOf(windowsRs(), "show_settings")).toContain("set_focus");
});

it("shows the dictation pill without activating gloss, so Cancel and Finish never bring gloss forward", () => {
  const body = bodyOf(windowsRs(), "show_dictation_island");
  expect(body).toContain("show_floating_without_activation(app, DICTATION)");
  expect(body).not.toContain("window.show()");
  expect(body).not.toContain("set_focus");
  expect(body).not.toContain("activate");
  expect(body).not.toContain("ActivationPolicy");
});

it("handles the pill buttons with commands that never open a gloss window", () => {
  const island = readFileSync(join(__dirname, "../desktop/src/island.ts"), "utf8");
  for (const id of ["stop", "cancel"]) {
    const start = island.indexOf(`${id}.addEventListener("click"`);
    expect(start, id).toBeGreaterThan(-1);
    const body = island.slice(start, island.indexOf("\n});", start));
    expect(body, id).not.toContain("open_settings");
    expect(body, id).not.toContain("open_editor");
  }
  const dismiss = readFileSync(join(TAURI_DIR, "dictation.rs"), "utf8");
  const dismissBody = bodyOf(dismiss, "dismiss_island");
  expect(dismissBody).not.toContain("show_settings");
  expect(dismissBody).not.toContain("set_focus");
});

it("orders front without making key on the main thread and re-dispatches off it", () => {
  const source = windowsRs();
  const nativeOrder = bodyOf(source, "order_front_non_activating");
  expect(nativeOrder).toMatch(/if !browser_allows_window_order\(window, label\)\s*\{\s*return;\s*\}/u);
  expect(nativeOrder.indexOf("browser_allows_window_order")).toBeLessThan(nativeOrder.indexOf("order_floating"));
  const helper = bodyOf(source, "show_floating_without_activation")
    + bodyOf(source, "show_floating_without_activation_logged")
    + bodyOf(source, "order_floating")
    + nativeOrder
    + bodyOf(source, "order_ns_window_front");
  expect(helper).toContain("orderFrontRegardless");
  expect(helper).toContain("order_floating");
  expect(helper).toContain("order_ns_window_front");
  expect(helper).toContain("MainThreadMarker");
  expect(helper).toContain("run_on_main_thread");
  expect(helper).not.toContain("makeKeyAndOrderFront");
  expect(helper).not.toContain("set_focus");
  expect(helper).not.toContain("activateIgnoringOtherApps");
});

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
    invoke: async (command: string, args?: unknown) => {
      calls.push([command, args ?? null]);
    },
    listen: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(() => undefined);
    },
  }));
  await import("../desktop/src/badge");
  const fire: (event: string, payload?: unknown) => void = (event, payload) =>
    (listeners.get(event) ?? []).forEach((handler) => handler(payload));
  return { badge, handlers, calls, fire };
}

it("the badge click dispatch keeps the badge until the compact opens", () => {
  const source = readFileSync(join(TAURI_DIR, "auto_check/runtime.rs"), "utf8");
  const body = bodyOf(source, "badge_click");
  expect(body).toContain("reason=badge-click");
  expect(body).not.toContain("hide_badge");
});

it("a badge click only invokes badge_click and never asks for focus", async () => {
  const { handlers, calls, fire } = await loadBadge();
  handlers.get("badge")!(2);
  fire("click");
  expect(calls).toEqual([["badge_click", null]]);
  expect(calls.some(([command]) => command.includes("focus"))).toBe(false);
});
