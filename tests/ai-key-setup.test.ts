import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { AiSettingsView } from "@/shared/ai-settings";
import {
  renderOnboarding, renderProviders,
} from "../desktop/src/ai-view";
import { providerLists, renderProviderWindow } from "../desktop/src/provider-rows";
import { createApi } from "../extension/lib/api.mjs";
import {
  MAC_APP_DOWNLOAD_URL,
  MAC_APP_PRESENCE_URL,
  MAC_APP_PROVIDERS_URL,
  macAppResponding,
  resolveSettingsTarget,
  waitForMacApp,
} from "../extension/lib/open-settings.mjs";
import { createRouter } from "../extension/lib/router.mjs";
import { readSettings } from "../extension/lib/settings.mjs";
import { statusKeepsIconDot, statusLineFor } from "../src/shared/suggestions/ui/status-line";

const provider = (over: Partial<AiSettingsView["providers"][number]>) => ({
  id: "x", name: "X", group: "Text" as const, recommended: false, serves: "Text", phrase: "", tooltip: "Tip.",
  keyAdded: false, more: false, keyPage: "example.test/keys", ...over,
});
const view = (keyAdded = false): AiSettingsView => ({
  providers: [
    provider({ id: "groq", name: "Groq", recommended: true, phrase: "Fast and cheap", keyAdded }),
    provider({ id: "openrouter", name: "OpenRouter", phrase: "One key for text and dictation" }),
    provider({ id: "soniox", name: "Soniox", serves: "Dictation", recommended: true, phrase: "Fast and cheap" }),
    provider({ id: "vercel", name: "Vercel AI Gateway", serves: "Text \u00b7 Dictation", more: false }),
    provider({ id: "mistral", name: "Mistral AI", more: true, phrase: "Mistral models" }),
    provider({ id: "custom", name: "OpenAI Compatible", more: true, phrase: "Your own address" }),
  ],
  tasks: {
    dictation: { models: [], fallbackModels: [], selected: null, backup: null },
    writing: { models: [], fallbackModels: [], selected: null, backup: null },
    practice: { models: [], fallbackModels: [], selected: null, backup: null },
  },
});

function visibleText(html: string): string {
  return html.replace(/<span class="tb"[^>]*>[\s\S]*?<\/span>/g, "").replace(/ aria-label="[^"]*"/g, "").replace(/<[^>]+>/g, " ");
}

describe("first-launch keys step", () => {
  it("lists the available providers, then More providers, and no steps or Back", () => {
    const html = renderOnboarding(view(), { menu: null, notes: {} });
    const text = visibleText(html).replace(/\s+/g, " ");
    expect(text).toContain("Add your API keys");
    expect(text).toContain("Keys stay on this Mac. You can change them later in Settings.");
    // The second recommended providers are on the page; the rest sit behind More providers.
    expect(text.indexOf("Groq")).toBeLessThan(text.indexOf("Soniox"));
    expect(text).toContain("Groq");
    expect(text).toContain("Soniox");
    expect(text).toContain("OpenRouter");
    expect(text).toContain("Vercel");
    expect(text).toContain("Recommended");
    expect(html).toContain('aria-label="Text models"');
    expect(html).toContain('aria-label="Dictation models"');
    expect(text).not.toContain("Mistral AI");
    expect(text).not.toContain("OpenAI Compatible");
    expect(html.match(/data-action="add-key"/g)).toHaveLength(4);
    expect(html).toContain('data-action="more"');
    expect(html).not.toContain("data-group=");
    expect(text).toContain("More providers");
    expect(text).not.toMatch(/\b(Back|Continue)\b/);
    expect(html).not.toContain('class="steps"');
    expect(html).not.toMatch(/\sstyle=/);
  });

  it("uses the same provider rows as the Providers page", () => {
    const onboarding = renderOnboarding(view(), { menu: null, notes: {} });
    const page = renderProviders(view(), { menu: null, notes: {} });
    const row = onboarding.match(/<div class="pr" data-row="groq">[\s\S]*?<\/div><\/div>/)![0];
    expect(page).toContain(row);
  });

  it("shows a provider as connected once its key is in, and never forces a key", () => {
    const html = renderOnboarding(view(true), { menu: null, notes: {} });
    expect(html).toContain(">Connected<");
    expect(html).not.toContain("Key added");
    expect(html).not.toContain('aria-label="Add key: Groq"');
    expect(html).toContain('data-action="menu" data-provider="groq"');
  });

  it("puts every other provider under More providers, the own server last under its heading", () => {
    expect(providerLists(view().providers).more.map((item) => item.id)).toEqual(["mistral", "custom"]);
    const html = renderProviderWindow(view().providers, { from: "providers" });
    expect(html).toContain("More providers");
    expect(html.indexOf("Mistral AI")).toBeLessThan(html.indexOf("OpenAI Compatible"));
    expect(html.indexOf("Your own server")).toBeLessThan(html.indexOf("OpenAI Compatible"));
    expect(html.indexOf("Mistral AI")).toBeLessThan(html.indexOf("Your own server"));
  });

  it("keeps the words free, paid, card, connect and disconnect off the step", () => {
    const text = visibleText(renderOnboarding(view(), { menu: null, notes: {} }));
    expect(text).not.toMatch(/\b(free|paid|card|connect|disconnect)\b/i);
  });

  it("says what works with the keys there are, and lets the person go on in every state", () => {
    const keys = (...ids: string[]) => {
      const { tasks, providers } = view();
      return { tasks, providers: providers.map((item) => ({ ...item, keyAdded: ids.includes(item.id) })) };
    };
    const foot = (...ids: string[]) => {
      const html = renderOnboarding(keys(...ids), { menu: null, notes: {} });
      const [, note, button] = /<div class="onb-foot"><p class="sub">(.*?)<\/p>\s*(<button[\s\S]*?<\/button>)<\/div>/.exec(html)!;
      expect(button).toContain('data-action="onb-done"');
      expect(button).not.toContain("disabled");
      return [note.replace("<br>", " "), button.replace(/<[^>]+>/g, "")];
    };
    expect(foot()).toEqual(["Spelling and basic grammar checks work without a key.", "Not now"]);
    expect(foot("groq")).toEqual(["Dictation needs a speech model.", "Done"]);
    expect(foot("soniox")).toEqual(["Style and practice need a text model.", "Done"]);
    expect(foot("groq", "soniox")).toEqual(["", "Done"]);
    expect(foot("vercel")).toEqual(["", "Done"]);
  });

  it("records the screen as seen and opens Settings with its one button", () => {
    const source = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(source).toMatch(/case "onb-done": leaveStep\(\)/);
    expect(source).toMatch(/function leaveStep\(\) \{\s*markStepSeen\(\);[\s\S]*?show\("general"\)/);
    // A key already added, a model on this Mac, or a step already seen, skips it.
    expect(source).toMatch(/if \(stepSeen\(\) \|\| stepAsking\) return;/);
    expect(source).toMatch(/some\(\(provider\) => provider\.keyAdded\) \|\| macModelTaken\(mac\.view\(\)\)\) \{ markStepSeen\(\); return; \}/);
    // The button never waits for a key: leaveStep makes no key call.
    const leave = source.match(/function leaveStep\(\) \{[\s\S]*?\n\}/)![0];
    expect(leave).not.toMatch(/aiApi|await/);
  });
});

describe("AI tab without a key", () => {
  const origin = "http://localhost:3000";
  const sender = { id: "gloss-extension", frameId: 0, documentId: "d", url: "https://mail.example/", tab: { id: 1, url: "https://mail.example/" } };

  function router(access: "byok" | "hosted", providers: unknown, status = 200) {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/me") {
        return new Response(JSON.stringify({ learner: { id: "l1", displayName: "L" }, accessMode: access, aiEnabled: true, quotas: null }));
      }
      return new Response(JSON.stringify({ providers }), { status });
    });
    const api = createApi({ fetch, resolveOrigin: async () => ({ origin }), randomId: () => "r" });
    return {
      fetch,
      router: createRouter({ api, extensionId: sender.id, getSettings: async () => readSettings({ appOrigin: origin, checksEnabled: true }), randomToken: () => "t" }),
    };
  }

  it("asks for a key only when the person brings their own and has added none", async () => {
    expect(await router("byok", [{ keyAdded: false }]).router.handle({ type: "ai-setup" }, sender)).toEqual({ ok: true, needsKey: true });
    expect(await router("byok", [{ keyAdded: true }]).router.handle({ type: "ai-setup" }, sender)).toEqual({ ok: true, needsKey: false });
    const hosted = router("hosted", []);
    expect(await hosted.router.handle({ type: "ai-setup" }, sender)).toEqual({ ok: true, needsKey: false });
    expect(hosted.fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(["/api/me", "/api/meta"]);
  });

  it("never claims a key is missing when the lookup fails", async () => {
    expect(await router("byok", null, 500).router.handle({ type: "ai-setup" }, sender)).toEqual({ ok: true, needsKey: false });
  });

  it("checks sentences without a separate key lookup", async () => {
    const { router: r, fetch } = router("byok", [{ keyAdded: false }]);
    await r.handle({
      type: "check", fieldId: "writing-field", text: "The fixture text.", sentences: ["The fixture text."],
      expectedIdentity: { origin, learnerId: "l1" },
    }, sender);
    const paths = fetch.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths.filter((path) => path === "/api/proofread")).toHaveLength(1);
    expect(paths).not.toContain("/api/ai-settings");
  });

  it("uses the registered Mac Providers URL for settings handoff", () => {
    expect(MAC_APP_PROVIDERS_URL).toBe("gloss://settings/providers");
  });

  it("uses a separate Mac Fallback URL for the pause action", async () => {
    const settings = await import("../extension/lib/open-settings.mjs");
    expect(settings.MAC_APP_WRITING_FALLBACK_URL).toBe("gloss://settings/models-writing-fallback");
    expect(settings.MAC_APP_WRITING_FALLBACK_URL).not.toBe(MAC_APP_PROVIDERS_URL);
  });

  it("detects a running Mac app only when its local listener answers gloss", async () => {
    expect(MAC_APP_PRESENCE_URL).toBe("http://127.0.0.1:47931/");
    expect(await macAppResponding(async () => ({ ok: true, text: async () => "gloss" }) as Response)).toBe(true);
    expect(await macAppResponding(async () => ({ ok: true, text: async () => "other" }) as Response)).toBe(false);
    expect(await macAppResponding(async () => { throw new Error("refused"); })).toBe(false);
    const background = readFileSync("extension/background.js", "utf8");
    expect(background).toContain('message.target === "settings"');
    expect(background).toContain("resolveSettingsTarget({ appWasRunning, appStarted })");
  });

  it("waits for a stopped Mac app to start its local listener", async () => {
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error("not started"))
      .mockResolvedValueOnce({ ok: true, text: async () => "gloss" } as Response);
    const sleep = vi.fn().mockResolvedValue(undefined);
    expect(await waitForMacApp(fetchImpl, { attempts: 3, intervalMs: 0, probeTimeoutMs: 10, sleep })).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it("stops waiting when the Mac app does not start", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("not installed"));
    const sleep = vi.fn().mockResolvedValue(undefined);
    expect(await waitForMacApp(fetchImpl, { attempts: 3, intervalMs: 0, probeTimeoutMs: 10, sleep })).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("sends a missing Mac app to the extension settings page, never to a stray app tab", () => {
    expect(resolveSettingsTarget({ appWasRunning: true, appStarted: false })).toBe("mac-app");
    expect(resolveSettingsTarget({ appWasRunning: false, appStarted: true })).toBe("mac-app");
    expect(resolveSettingsTarget({ appWasRunning: false, appStarted: false })).toBe("extension-page");
    // The settings page carries the one-line Mac note with a public link.
    expect(MAC_APP_DOWNLOAD_URL).toBe("https://gloss.li/install#mac");
    const options = readFileSync("extension/options.html", "utf8");
    expect(options).toContain("gloss</span> for Mac");
    expect(options).toContain("Get it");
    expect(options).toContain(`href="${MAC_APP_DOWNLOAD_URL}"`);
    expect(options).not.toMatch(/provider key on the|hosted access|cannot access or use/i);
  });

  it("keeps outdated website-key guidance out of the extension surfaces", () => {
    const surfaces = [
      "extension/options.html",
      "extension/popup.html",
      "extension/popup.js",
      "extension/lib/status.mjs",
      "extension/content/writing-controller.js",
      "extension/content/panel.js",
    ];
    const text = surfaces.map((file) => readFileSync(file, "utf8")).join("\n");
    expect(text).not.toMatch(/provider key on website|connect your own provider key|cannot access or use that key|cloud checks here need hosted access|add an API key to get AI suggestions|it takes a minute in gloss settings/i);
  });

  it("offers the same Settings action for a missing key on either surface", () => {
    expect(statusLineFor({ kind: "key_missing" })).toMatchObject({
      severity: "info", text: "AI is off", action: { id: "update-key", label: "Add key" },
    });
    expect(statusKeepsIconDot(statusLineFor({ kind: "key_missing" }))).toBe(false);
    expect(statusKeepsIconDot(statusLineFor({ kind: "key_missing", provider: "Groq" }))).toBe(true);
    const controller = readFileSync("extension/content/writing-controller.js", "utf8");
    expect(controller).toContain('problemLine({ kind: "key_missing" }, null, "settings")');
  });
});
