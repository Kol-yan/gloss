import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Every Tauri window must be covered by a capability that grants the
// frontend event IPC (`core:event:default`, i.e. listen/unlisten/emit):
// the Mac card window was missing from capabilities/default.json, so its
// `listen("card-view")` was denied, every Rust `emit_to(CARD, "card-view")`
// was lost and `show_card` showed an empty window (GLOSS-145).
describe("every Tauri window can use frontend event IPC", () => {
  function windowLabels(): string[] {
    const config = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8")) as {
      app: { windows: Array<{ label: string }> };
    };
    return config.app.windows.map((window) => window.label);
  }

  function capabilities(): Array<{ windows?: string[]; permissions?: unknown }> {
    return readdirSync("desktop/src-tauri/capabilities")
      .filter((file) => file.endsWith(".json"))
      .map((file) => JSON.parse(readFileSync(join("desktop/src-tauri/capabilities", file), "utf8")) as {
        windows?: string[];
        permissions?: unknown;
      });
  }

  function eventCoveredLabels(): string[] {
    const covered = new Set<string>();
    for (const capability of capabilities()) {
      const permissions = Array.isArray(capability.permissions) ? capability.permissions.map(String) : [];
      const grantsEvents =
        permissions.includes("core:event:default") ||
        permissions.some((permission) => permission === "core:event:allow-listen" || String(permission).startsWith("core:event:allow-listen:"));
      if (!grantsEvents) continue;
      for (const label of capability.windows ?? []) covered.add(label);
    }
    return [...covered];
  }

  it("covers every window label from tauri.conf.json", () => {
    const covered = eventCoveredLabels();
    for (const label of windowLabels()) {
      expect(covered, `window "${label}" has no capability granting frontend event IPC`).toContain(label);
    }
  });

  it("covers the card window that renders card-view events", () => {
    expect(eventCoveredLabels()).toContain("card");
    expect(readFileSync("desktop/src/card.ts", "utf8")).toContain('listen<CardViewModel | string>("card-view"');
  });
});
