import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";
import { BADGE_CSS } from "@/shared/suggestions/ui/badge";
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

it("draws the shared round badge with the count from the shared view model", () => {
  const classes = new Set<string>();
  const attributes: Record<string, string> = {};
  const overlays: Array<{ kind: string; text: string }> = [];
  const badge = {
    dataset: {} as Record<string, string>,
    classList: {
      add: (name: string) => { classes.add(name); },
      remove: (name: string) => { classes.delete(name); },
    },
    addEventListener() {},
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
  let receive: ((fixes: number) => void) | undefined;
  const bridge = {
    byId: () => badge,
    invoke: async () => undefined,
    listen: (event: string, handler: (fixes: number) => void) => {
      expect(event).toBe("badge");
      receive = handler;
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

  receive!(3);
  expect(overlays).toEqual([{ kind: "count", text: "3" }]);
  expect(classes.has("has-count")).toBe(true);
  expect(badge.dataset.fixes).toBe("3");
  expect(attributes["aria-label"]).toBe(badgeAccessibleName(3));
  expect(attributes["aria-label"]).toBe("Open gloss writing suggestions, 3 open");
  receive!(0);
  expect(classes.has("has-count")).toBe(false);
  expect(overlays.some((overlay) => overlay.kind === "brand-mark")).toBe(true);
});

it("keeps the desktop badge stylesheet in sync with the shared badge CSS", () => {
  const file = readFileSync("desktop/src/badge-shared.css", "utf8").replace(/\s+/g, " ");
  for (const line of BADGE_CSS.split("\n").map((part) => part.trim()).filter(Boolean)) {
    if (/^[{}]+$/.test(line)) continue;
    expect(file.replace(/\s+/g, " ")).toContain(line.replace(/\s+/g, " "));
  }
});
