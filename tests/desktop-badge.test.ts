import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";
import { BADGE_CSS, BADGE_MARK_FILL_UNAVAILABLE, NO_TEXT_LABEL } from "@/shared/suggestions/ui/badge";
import { badgeAccessibleName } from "@/shared/suggestions/view-model";

function transpileCjs(source: string): string {
  return ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS });
}

function loadCjs(file: string): Record<string, unknown> {
  const holder = { exports: {} as Record<string, unknown> };
  void file;
  void holder;
  return holder.exports;
}

void loadCjs;

function loadBadge() {
  const classes = new Set<string>();
  const attributes: Record<string, string> = {};
  const overlays: Array<{ kind: string; text: string }> = [];
  const listeners = new Map<string, Array<(event?: unknown) => void>>();
  const invoked: string[] = [];
  const calls: Array<[string, unknown]> = [];
  const badge = {
    dataset: {} as Record<string, string>,
    title: "",
    classList: {
      add: (name: string) => { classes.add(name); },
      remove: (name: string) => { classes.delete(name); },
    },
    addEventListener: (event: string, handler: (event?: unknown) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
    },
    setPointerCapture: () => undefined,
    setAttribute: (name: string, value: string) => { attributes[name] = value; },
    querySelectorAll: (selector: string) => {
      const kinds = selector.split(",").map((part) => part.trim().replace(/^\./, ""));
      return overlays
        .filter((overlay) => kinds.includes(overlay.kind))
        .map((overlay) => ({ remove: () => { overlays.splice(overlays.indexOf(overlay), 1); } }));
    },
    append: (node: { textContent: string }) => { overlays.push({ kind: "count", text: node.textContent }); },
    insertAdjacentHTML: (_position: string, html: string) => { overlays.push({ kind: "brand-mark", text: html }); },
  };
  const fakeDocument = {
    createElement: () => {
      let text = "";
      return {
        setAttribute: () => {},
        set textContent(value: string) { text = value; },
        get textContent() { return text; },
      };
    },
  };
  const handlers = new Map<string, (payload: unknown) => void>();
  const bridge = {
    byId: () => badge,
    invoke: async (command: string, args?: unknown) => {
      invoked.push(command);
      calls.push([command, args ?? null]);
    },
    listen: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(() => undefined);
    },
  };
  const viewModel = { exports: {} as Record<string, unknown> };
  const sharedUi = { exports: {} as Record<string, unknown> };
  const context = {
    document: fakeDocument,
    console,
    require: (specifier: string): unknown => {
      if (specifier === "./bridge") return bridge;
      if (specifier.endsWith("suggestions/view-model")) return viewModel.exports;
      if (specifier.endsWith("suggestions/ui/badge")) return sharedUi.exports;
      throw new Error(`Unexpected import ${specifier}`);
    },
    module: viewModel,
    exports: viewModel.exports,
  };
  runInNewContext(transpileCjs(readFileSync("src/shared/suggestions/view-model.ts", "utf8")), context);
  context.module = sharedUi;
  context.exports = sharedUi.exports;
  runInNewContext(transpileCjs(readFileSync("src/shared/suggestions/ui/badge.ts", "utf8")), context);
  const appModule = { exports: {} as Record<string, unknown> };
  context.module = appModule;
  context.exports = appModule.exports;
  runInNewContext(transpileCjs(readFileSync("desktop/src/badge.ts", "utf8")), context);
  const fire = (event: string, payload?: unknown) => (listeners.get(event) ?? []).forEach((handler) => handler(payload));
  const click = () => fire("click");
  return { badge, classes, attributes, overlays, handlers, invoked, calls, click, fire };
}

it("draws the shared round badge with the count from the shared view model", () => {
  const { badge, classes, attributes, overlays, handlers } = loadBadge();
  expect([...handlers.keys()].sort()).toEqual(["badge", "badge-unavailable"]);
  const receive = handlers.get("badge")!;
  receive(3);
  expect(overlays).toEqual([{ kind: "count", text: "3" }]);
  expect(classes.has("has-count")).toBe(true);
  expect(badge.dataset.fixes).toBe("3");
  expect(attributes["aria-label"]).toBe(badgeAccessibleName(3));
  expect(attributes["aria-label"]).toBe("Open gloss writing suggestions, 3 open");
  receive(0);
  expect(classes.has("has-count")).toBe(false);
  expect(overlays.some((overlay) => overlay.kind === "brand-mark")).toBe(true);
});

it("shows a gray badge that only says No text available where text cannot be read", async () => {
  const { badge, classes, attributes, overlays, handlers, invoked, click } = loadBadge();
  handlers.get("badge-unavailable")!(null);
  expect(classes.has("unavailable")).toBe(true);
  expect(classes.has("has-count")).toBe(false);
  expect(attributes["aria-label"]).toBe(NO_TEXT_LABEL);
  expect(badge.title).toBe("No text available");
  expect(overlays).toHaveLength(1);
  expect(overlays[0].text).toContain(`fill="${BADGE_MARK_FILL_UNAVAILABLE}"`);
  click();
  await Promise.resolve();
  expect(invoked).toEqual([]);
  // A readable field brings the normal badge back.
  handlers.get("badge")!(2);
  expect(classes.has("unavailable")).toBe(false);
  expect(badge.title).toBe("Open gloss writing suggestions");
  click();
  await Promise.resolve();
  expect(invoked).toEqual(["badge_click"]);
});

it("drags the badge instead of opening it when the pointer moves", async () => {
  const { handlers, invoked, calls, click, fire } = loadBadge();
  handlers.get("badge")!(2);
  fire("pointerdown", { button: 0, screenX: 100, screenY: 100, pointerId: 1 });
  fire("pointerup", { button: 0, screenX: 130, screenY: 92, pointerId: 1 });
  click();
  await Promise.resolve();
  expect(calls).toEqual([["badge_drag", { dx: 30, dy: -8 }]]);
  // A press that barely moves is a click and opens the compact window.
  fire("pointerdown", { button: 0, screenX: 10, screenY: 10, pointerId: 1 });
  fire("pointerup", { button: 0, screenX: 11, screenY: 10, pointerId: 1 });
  click();
  await Promise.resolve();
  expect(invoked).toEqual(["badge_drag", "badge_click"]);
});

it("grows the gray badge window for its hover label and shrinks it back", async () => {
  const { handlers, calls, fire } = loadBadge();
  fire("mouseenter");
  // A readable field's badge shows no label.
  expect(calls).toEqual([]);
  handlers.get("badge-unavailable")!(null);
  fire("mouseenter");
  fire("mouseleave");
  await Promise.resolve();
  expect(calls).toEqual([["badge_tip", { show: true }], ["badge_tip", { show: false }]]);
});

it("keeps the desktop badge stylesheet in sync with the shared badge CSS", () => {
  const file = readFileSync("desktop/src/badge-shared.css", "utf8").replace(/\s+/g, " ");
  for (const line of BADGE_CSS.split("\n").map((part) => part.trim()).filter(Boolean)) {
    if (/^[{}]+$/.test(line)) continue;
    expect(file.replace(/\s+/g, " ")).toContain(line.replace(/\s+/g, " "));
  }
});
