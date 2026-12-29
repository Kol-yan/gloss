// A provider's own window: what it keeps, and the switches only it has.
import { describe, expect, it } from "vitest";
import { renderAddKey, usesPreset } from "../desktop/src/ai-view";
import { providerRow } from "../desktop/src/provider-rows";
import { PROVIDER_CATALOG } from "@/server/models/catalog";
import { ownServerRetention, type AiProviderView, type AiSettingsView } from "@/shared/ai-settings";

function provider(id: string, keyAdded = false, on = false): AiProviderView {
  const entry = PROVIDER_CATALOG.find((item) => item.id === id)!;
  return { id, name: entry.name, group: "Text", recommended: false, serves: "Text", phrase: "", tooltip: entry.screen.tooltip,
    keyAdded, more: false, keyPage: entry.screen.keyPage, data: entry.screen.data,
    ...(entry.screen.options ? { options: entry.screen.options.map((option) => ({ ...option, on })) } : {}) };
}
const form = (item: AiProviderView, preset = false) => renderAddKey(item, { provider: item.id, error: null, busy: false }, preset);

describe("what a provider keeps", () => {
  it.each(PROVIDER_CATALOG.map((item) => [item.id, item.screen.data] as const))("%s says it briefly, with its page and a date", (_id, data) => {
    expect(data.text.match(/[.!?](?=\s|$)/g)!.length).toBeLessThanOrEqual(2);
    expect(new URL(`https://${data.page}`).pathname.length).toBeGreaterThan(1);
    expect(data.checkedAt).toMatch(/^2026-\d\d-\d\d$/);
    expect(data.text).not.toMatch(/nobody|never stores|zero data retention/i);
  });

  it("stands in the Add key window, also once the key is there", () => {
    expect(form(provider("groq"))).toContain("Groq doesn\u2019t train on your text and normally doesn\u2019t store it.");
    expect(form(provider("groq"))).toContain('data-page="console.groq.com/docs/your-data"');
    expect(providerRow(provider("groq"), false, null)).not.toContain("Data policy");
    // The row no longer carries it: the same window, reopened, still does.
    expect(providerRow(provider("groq", true), false, null)).not.toContain("Data policy");
    expect(form(provider("groq", true))).toContain("Groq doesn\u2019t train on your text and normally doesn\u2019t store it.");
    expect(form(provider("groq", true))).toContain('data-page="console.groq.com/docs/your-data"');
  });

  it("never promises that text stays here, because a local server can pass it on", () => {
    for (const address of ["http://127.0.0.1:11434/v1", "http://localhost:1234/v1", "http://[::1]:1234/v1"]) {
      expect(ownServerRetention(address)).toBe("Goes to this server on your Mac. If its model runs elsewhere, your text goes there too.");
    }
    for (const address of ["http://192.168.1.20:11434/v1", "https://localhost.example.com/v1", "https://127.0.0.1.example.com", "http://mac.local/v1", "", undefined]) {
      expect(ownServerRetention(address)).toBe("gloss can\u2019t tell what this server keeps.");
    }
  });
});

describe("the OpenRouter window", () => {
  it("shows the switch when the key is added, and no other provider has one", () => {
    expect(form(provider("openrouter"))).toMatch(/Zero data retention[\s\S]*value="zero_retention"[^>]*\/>/);
    expect(form(provider("openrouter"))).not.toContain(" checked");
    for (const { id } of PROVIDER_CATALOG) if (id !== "openrouter") expect(form(provider(id))).not.toContain('role="switch"');
  });

  it("is the same window later, with the key kept", () => {
    const html = form(provider("openrouter", true, true));
    expect(html).toContain("Key added. Paste a new one to replace it");
    expect(html).toContain(">Save<");
    expect(html).toContain(" checked");
    expect(html).toContain("Get a key on openrouter.ai");
    expect(html).toContain(">Remove key</button>");
    expect(providerRow(provider("openrouter", true), true, null)).toMatch(/>Edit</);
    expect(providerRow(provider("groq", true), true, null)).toMatch(/>Replace key</);
    expect(form(provider("groq", true))).toContain(">Add<");
  });

  it("says openly that a preset is outside it", () => {
    const view = (model: string) => ({ providers: [], tasks: { writing: { models: [], fallbackModels: [], backup: null,
      selected: { provider: "openrouter", model } } } }) as unknown as AiSettingsView;
    expect(usesPreset(view("@preset/mine"), "openrouter")).toBe(true);
    expect(usesPreset(view("openai/gpt-oss-120b"), "openrouter")).toBe(false);
    expect(usesPreset(view("openai/gpt-oss-120b@preset/mine"), "openrouter")).toBe(true);
    const line = '<p class="keeps">Doesn\u2019t apply to your preset. Set it in the preset on OpenRouter.</p>';
    expect(form(provider("openrouter", true), true)).toContain(line);
    expect(form(provider("openrouter", true))).not.toContain("your preset");
  });
});
