import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync("extension/lib/extension-api.js", "utf8");

function loadLayer(globals: Record<string, unknown> = {}) {
  const context: Record<string, unknown> = { ...globals };
  runInNewContext(source, context);
  return context.GlossExtensionApi as {
    api: unknown;
    createContextMenu(properties: unknown): Promise<void>;
  };
}

describe("shared extension API layer", () => {
  it("selects Firefox's promise-based browser API", async () => {
    const properties = { id: "check", contexts: ["selection"] };
    const browser = { contextMenus: { create: vi.fn().mockResolvedValue(1) } };
    const chrome = { contextMenus: { create: vi.fn() } };
    const layer = loadLayer({ browser, chrome });

    expect(layer.api).toBe(browser);
    await layer.createContextMenu(properties);
    expect(browser.contextMenus.create).toHaveBeenCalledWith(properties);
    expect(chrome.contextMenus.create).not.toHaveBeenCalled();
  });

  it("consumes Chrome callback errors without exposing them", async () => {
    const properties = { id: "check", contexts: ["selection"] };
    let errorReads = 0;
    const runtime = Object.defineProperty({}, "lastError", {
      get() {
        errorReads += 1;
        return { message: "hidden platform error" };
      },
    });
    const create = vi.fn((_properties: unknown, callback: () => void) => callback());
    const chrome = { runtime, contextMenus: { create } };
    const layer = loadLayer({ chrome });

    expect(layer.api).toBe(chrome);
    await layer.createContextMenu(properties);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith(properties, expect.any(Function));
    expect(errorReads).toBe(1);
  });

  it("returns no browser API outside an extension context", () => {
    expect(loadLayer().api).toBeNull();
  });
});
