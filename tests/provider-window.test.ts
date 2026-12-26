// A provider's own window: what it keeps, and the switches only it has.
import { describe, expect, it } from "vitest";
import { providerRow, renderAddKey } from "../desktop/src/ai-view";
import { PROVIDER_CATALOG } from "@/server/models/catalog";
import { ownServerRetention, type AiProviderView } from "@/shared/ai-settings";

function provider(id: string, keyAdded = false): AiProviderView {
  const entry = PROVIDER_CATALOG.find((item) => item.id === id)!;
  return { id, name: entry.name, group: entry.group, recommended: false, serves: "Text", phrase: "", tooltip: entry.screen.tooltip,
    keyAdded, more: false, keyPage: entry.screen.keyPage, data: entry.screen.data };
}
const form = (item: AiProviderView) => renderAddKey(item, { provider: item.id, error: null, busy: false });

describe("what a provider keeps", () => {
  it.each(PROVIDER_CATALOG.map((item) => [item.id, item.screen.data] as const))("%s says it briefly, with its page and a date", (_id, data) => {
    expect(data.text.match(/[.!?](?=\s|$)/g)!.length).toBeLessThanOrEqual(2);
    expect(new URL(`https://${data.page}`).pathname.length).toBeGreaterThan(1);
    expect(data.checkedAt).toMatch(/^2026-\d\d-\d\d$/);
    expect(data.text).not.toMatch(/nobody|never stores|zero data retention/i);
  });

  it("stands in the Add key window, and behind the ? once the key is there", () => {
    expect(form(provider("groq"))).toContain("Groq normally doesn\u2019t store your text.");
    expect(form(provider("groq"))).toContain('data-page="console.groq.com/docs/your-data"');
    expect(providerRow(provider("groq"), false, null)).not.toContain("Data policy");
    expect(providerRow(provider("groq", true), false, null)).toContain("Data policy");
  });

  it("promises this Mac only for an address of this Mac", () => {
    for (const address of ["http://127.0.0.1:11434/v1", "http://localhost:1234/v1", "http://[::1]:1234/v1"]) {
      expect(ownServerRetention(address)).toBe("Stays on this Mac.");
    }
    for (const address of ["http://192.168.1.20:11434/v1", "https://localhost.example.com/v1", "https://127.0.0.1.example.com", "http://mac.local/v1", "", undefined]) {
      expect(ownServerRetention(address)).toBe("gloss can\u2019t tell what this server keeps.");
    }
  });
});
