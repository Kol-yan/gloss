import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AiSettingsView, AiUsageView } from "@/shared/ai-settings";
import { PROVIDER_ICONS } from "../desktop/src/ai-icons";
import {
  failedAddKeyState, formatSpent, logo, renderAddKey, renderModels, renderMore, renderProviders, renderUsage, TASKS,
} from "../desktop/src/ai-view";
import { dedupeModels, handlePickerKey, isPresetValue, planProbe, renderModelPicker } from "../desktop/src/model-picker";
import { SCREEN_PROVIDERS } from "../src/server/models/screen-providers";
import { focusFallbackField } from "../desktop/src/fallback-field";
import { fallbackTaskFromSettingsPage } from "../src/shared/suggestions/ui/fallback-link";

const view: AiSettingsView = {
  providers: [
    { id: "meta", name: "Meta", group: "Dictation", recommended: false, phrase: "Live speech to text",
      tooltip: "Meta's speech and text models.", keyAdded: true, more: false, keyPage: "dev.meta.ai" },
    { id: "groq", name: "Groq", group: "Text", recommended: true, phrase: "Fast text inference",
      tooltip: "Free plan without a card. Daily limits apply.", keyAdded: true, more: false, keyPage: "console.groq.com/keys" },
    { id: "openrouter", name: "OpenRouter", group: "Text", recommended: false, phrase: "Routes to many providers",
      tooltip: "One key reaches many models.", keyAdded: false, more: false, keyPage: "openrouter.ai/settings/keys" },
    { id: "gemini-compatible", name: "Google Gemini", group: "Text", recommended: false, phrase: "",
      tooltip: "Gemini.", keyAdded: false, more: true, keyPage: "aistudio.google.com/apikey" },
    { id: "custom", name: "OpenAI-compatible", group: "Text", recommended: false, phrase: "Your own address",
      tooltip: "Your own address.", keyAdded: false, more: true, keyPage: "" },
  ],
  tasks: {
    dictation: {
      models: [{ provider: "meta", providerName: "Meta", model: "muse-voice-transcribe-1.0", name: "Muse Voice Transcribe",
        recommended: false, phrase: "", tooltip: "", preview: false, mode: "Live" }],
      fallbackModels: [],
      selected: { provider: "meta", model: "muse-voice-transcribe-1.0" }, backup: null,
    },
    writing: {
      models: [
        { provider: "groq", providerName: "Groq", model: "openai/gpt-oss-120b", name: "GPT-OSS 120B", recommended: true,
          phrase: "500 tokens per second", tooltip: "", preview: false, mode: null },
        { provider: "groq", providerName: "Groq", model: "openai/gpt-oss-20b", name: "GPT-OSS 20B", recommended: false,
          phrase: "", tooltip: "", preview: false, mode: null },
      ],
      fallbackModels: [
        { provider: "openrouter", providerName: "OpenRouter", model: "openai/gpt-oss-120b", name: "GPT-OSS 120B",
          recommended: false, phrase: "", tooltip: "", preview: false, mode: null, sameModel: true },
        { provider: "openrouter", providerName: "OpenRouter", model: "openai/gpt-oss-20b", name: "GPT-OSS 20B",
          recommended: false, phrase: "", tooltip: "", preview: false, mode: null, sameModel: false },
      ],
      selected: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null,
    },
    practice: { models: [], fallbackModels: [], selected: null, backup: null },
  },
};
const usage: AiUsageView = {
  month: "2026-11",
  rows: [
    { provider: "groq", providerName: "Groq", costMicros: 0, requests: 1240, priceUnknown: false, unpricedRequests: 0 },
    { provider: "openrouter", providerName: "OpenRouter", costMicros: null, requests: 3, priceUnknown: true, unpricedRequests: null },
  ],
};

function everyScreen(): string[] {
  return [
    ...TASKS.map((task) => renderModels(view, task.id)),
    renderProviders(view, { menu: "groq", notes: {} }),
    renderAddKey(view.providers[1]!, { provider: "groq", error: "That key did not work.", busy: false, key: "temporary-invalid-entry" }),
    renderAddKey(view.providers[4]!, { provider: "custom", error: null, busy: false }),
    renderMore(view, "Text"),
    renderUsage(usage),
  ];
}

// What a person can read on the screen: tooltips are dropped on purpose.
function visibleText(html: string): string {
  return html
    .replace(/<span class="tb"[^>]*>[\s\S]*?<\/span>/g, "")
    .replace(/ aria-label="[^"]*"/g, "")
    .replace(/<[^>]+>/g, " ");
}

describe("AI pages of the settings window", () => {
  it("never show free, paid, card or Disconnect outside a tooltip", () => {
    for (const html of everyScreen()) {
      const text = visibleText(html);
      expect(text).not.toMatch(/\b(free|paid|card)\b/i);
      expect(text).not.toMatch(/\bdisconnect\b/i);
    }
    // The same words stay available in a tooltip.
    expect(renderProviders(view, { menu: null, notes: {} })).toContain("Free plan without a card");
    for (const file of ["ai-view.ts", "ai-settings.ts", "ai-api.ts", "ai-icons.ts"]) {
      // The stylesheet class "card" is not a word on the screen.
      const source = readFileSync(`desktop/src/${file}`, "utf8").replace(/class="card"/g, "");
      expect(source).not.toMatch(/\b(free|paid|card|disconnect)\b/i);
    }
  });

  it("asks for one API key and never for a field that guesses the provider", () => {
    const own = renderAddKey(view.providers[1]!, { provider: "groq", error: null, busy: false });
    expect(own.match(/<input/g)).toHaveLength(1);
    expect(own).toContain("API key");
    expect(own).toContain("Get a key on console.groq.com ↗");
    expect(own).toContain(">Cancel<");
    expect(own).toContain(">Add<");
    const custom = renderAddKey(view.providers[4]!, { provider: "custom", error: null, busy: false });
    expect(custom.match(/<input/g)).toHaveLength(3);
    expect(custom).toMatch(/for="ai-name"[^>]*>Name</);
    expect(custom).toMatch(/for="ai-address"[^>]*>Address</);
  });

  it("keeps the entered key visible in its field after the provider test fails", () => {
    const failedState = failedAddKeyState({ provider: "groq", error: null, busy: true },
      "temporary-invalid-entry", "That key did not work.");
    const rendered = renderAddKey(view.providers[1]!, failedState);
    expect(failedState).toMatchObject({ key: "temporary-invalid-entry", error: "That key did not work.", busy: false });
    expect(rendered).toContain('type="password" name="key"');
    expect(rendered).toContain('value="temporary-invalid-entry"');
    expect(rendered).toContain("That key did not work.");
  });

  it("shows one short line when Models has no keys and Usage has no spending", () => {
    const empty = structuredClone(view);
    empty.providers.forEach((provider) => { provider.keyAdded = false; });
    empty.tasks.dictation.models = [];
    empty.tasks.dictation.selected = null;
    const models = renderModels(empty, "dictation");
    expect(models).toContain("Add a provider key to see models.");
    expect(models).not.toContain('class="thead');
    expect(models).not.toContain('role="radio"');

    const withKey = structuredClone(view);
    withKey.tasks.dictation.models = [];
    withKey.tasks.dictation.selected = null;
    expect(renderModels(withKey, "dictation"))
      .toContain("No models are available for this task with your current keys.");

    const noUsage = renderUsage({ month: "2026-11", rows: [] });
    expect(noUsage).toContain("No provider spending yet.");
    expect(noUsage).not.toContain('class="thead');
  });

  it("shows known spend beside the number of unpriced requests", () => {
    const rendered = renderUsage({ month: "2026-11", rows: [{ provider: "meta", providerName: "Meta",
      costMicros: 2_631, requests: 14, priceUnknown: true, unpricedRequests: 1 }] });
    expect(rendered).toContain("<$0.01");
    expect(rendered).toContain("1 unpriced");
    expect(rendered).not.toContain("price unknown");
  });

  it("keeps a saved fallback visible before its provider catalog loads", () => {
    const saved = structuredClone(view);
    saved.tasks.writing.backup = { provider: "openrouter", model: "vendor/model-7" };
    saved.tasks.writing.fallbackModels = [];
    const html = renderModels(saved, "writing");
    expect(html).toContain("OpenRouter · vendor/model-7");
    expect(html).not.toMatch(/id="ai-fallback"[^>]*>[\s\S]*?<span>None<\/span>/);
  });

  it("builds Models like the picture: tabs, a disabled local switch, radio rows, mode, footer", () => {
    const dictation = renderModels(view, "dictation");
    expect(TASKS.map((task) => task.label)).toEqual(["Dictation", "Writing", "Practice"]);
    expect(dictation).toContain("API keys");
    expect(dictation).toMatch(/Local models/);
    expect(dictation).toContain('aria-disabled="true"');
    expect(dictation).toContain("Mode");
    expect(dictation).toContain("Live");
    expect(dictation).toContain("Test it");
    expect(dictation).toContain("Meta · <span class=\"mono\">muse-voice-transcribe-1.0</span>");
    expect(dictation).toContain("+ Add provider");
    expect(dictation).toContain("Fallback");
    expect(dictation).toContain("Add another model or provider to use a fallback");
    const writing = renderModels(view, "writing");
    expect(writing).not.toContain(">Mode<");
    expect(writing).not.toContain("Test it");
    expect(writing).toContain("Recommended");
    expect(writing).toContain("Choose another model");
    expect(writing).toContain("If the main model hits a limit or stops answering, gloss sends that request to this model.");
    expect(writing.match(/role="radio"/g)).toHaveLength(2);
    expect(writing.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(writing).toContain(">None<");
    const fallbackList = renderModels(view, "writing", null, true);
    expect(fallbackList).toContain("Same model");
    expect(fallbackList.indexOf("OpenRouter · GPT-OSS 120B")).toBeLessThan(fallbackList.indexOf("OpenRouter · GPT-OSS 20B"));
    const selected = structuredClone(view);
    selected.tasks.writing.backup = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    expect(renderModels(selected, "writing")).toContain("OpenRouter · GPT-OSS 120B");
    expect(renderModels(selected, "writing", null, true)).toContain("Same model");
    expect(renderModels(view, "practice")).toContain("No models are available for this task with your current keys.");
  });

  it("routes Test it through the selected provider's key test", () => {
    const dictation = renderModels(view, "dictation");
    expect(dictation).toMatch(/data-action="test-model" data-provider="meta" data-model="[^"]+"/);
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toMatch(/case "test-model"[\s\S]*?const model = target\.dataset\.model \?\? ""[\s\S]*?aiApi\.testKey\(owner, model\)/);
  });

  it("opens preset help through the system browser and Escape returns to the list", () => {
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    // The help link is a data-action, never an <a href> inside Settings.
    expect(settings).toMatch(/case "open-preset-page"[\s\S]*?aiApi\.openKeyPage\(page\)/);
    expect(settings).toMatch(/event\.key === "Escape" && presetOpen &&[\s\S]*?\.model-picker[\s\S]*?presetOpen = false;[\s\S]*?\[data-action="toggle-preset"\]/);
  });

  it("keeps catalog models across a checked choice saved while list GETs are pending", () => {
    // A checked entry (explicit flag missing counts as checked) needs no probe,
    // so the save response must not drop the pending providers' catalogs.
    const catalog = [
      { provider: "groq", providerName: "Groq", model: "openai/gpt-oss-120b", name: "GPT-OSS 120B",
        recommended: false, phrase: "", tooltip: "", preview: false, mode: null },
      { provider: "openrouter", providerName: "OpenRouter", model: "openai/gpt-oss-20b", name: "GPT-OSS 20B",
        recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked: false },
    ];
    const isUnchecked = (choice: { provider: string; model: string } | null) => {
      if (!choice) return false;
      const known = catalog.find((model) => `${model.provider}|${model.model}` === `${choice.provider}|${choice.model}`);
      if (!known) return true;
      return (known as { checked?: boolean }).checked === false;
    };
    expect(isUnchecked({ provider: "groq", model: "openai/gpt-oss-120b" })).toBe(false);
    expect(planProbe(
      { primary: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null },
      { primary: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null },
      isUnchecked,
    )).toBeNull();
    // The merge the controller applies after the save reuses the same catalog:
    // saved models plus the already-arrived provider lists stay visible.
    const saved = [{ provider: "groq", providerName: "Groq", model: "openai/gpt-oss-120b",
      name: "GPT-OSS 120B", recommended: false, phrase: "", tooltip: "", preview: false, mode: null }];
    const merged = dedupeModels([...saved, ...catalog]);
    expect(merged.map((model) => `${model.provider}|${model.model}`)).toEqual(
      expect.arrayContaining(["groq|openai/gpt-oss-120b", "openrouter|openai/gpt-oss-20b"]));
    // Wiring: only the latest save may render, and it drops just the loading
    // badges while failed ones stay.
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toMatch(/const generation = \+\+chooseGeneration;[\s\S]*?if \(generation !== chooseGeneration\) return;/);
    const choose = settings.slice(settings.indexOf("async function choose"), settings.indexOf("async function submitKey"));
    expect(choose).not.toContain("++settingsLoadRevision");
    expect(settings).toContain("view = withProviderModels(next)");
  });

  it("returns from the preset subview to the picker list on Escape from any child control", () => {
    // The open subview replaces the list inside the same popover: input, help
    // line with the system-browser button, and a Back row — never an <a href>.
    const open = renderModelPicker([], "", "", "pick-model", "ai-model-picker",
      false, { open: true, value: "", error: null }, []);
    expect(open).toContain('class="preset-input"');
    expect(open).toContain('data-action="open-preset-page"');
    expect(open).toContain('data-action="toggle-preset"');
    expect(open).not.toContain("<a href");
    expect(isPresetValue("@preset/my-preset")).toBe(true);
    expect(isPresetValue("not a preset")).toBe(false);
    // With the field closed but a value kept, the list still offers the row
    // that reopens it, so focus has somewhere to land after Escape.
    const list = renderModelPicker(
      [{ provider: "openrouter", providerName: "OpenRouter", model: "m", name: "M",
        recommended: false, phrase: "", tooltip: "", preview: false, mode: null }],
      "openrouter|m", "", "pick-model", "ai-model-picker",
      false, { open: false, value: "@preset/my-preset", error: null },
      [{ provider: "openrouter", providerName: "OpenRouter", state: "loading" }]);
    expect(list).toContain("Use a preset…");
    expect(list).not.toContain('class="preset-input"');
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toContain('event.key === "Escape" && presetOpen && (event.target as HTMLElement).closest(".model-picker")');
    expect(handlePickerKey({ query: "", active: 0 }, "Escape", 3)).toEqual({ kind: "close", refocus: true });
  });

  it("keeps the picker screenshot harness under a stable filename", () => {
    expect(existsSync("tests/desktop-model-picker-harness.ts")).toBe(true);
  });

  it("renders saved settings before loading provider lists and rejects stale list responses", () => {
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toMatch(/view = withProviderModels\(nextView\);[\s\S]*?render\(\);[\s\S]*?void loadProviderModelsForTask\(nextView, task, revision\)/);
    expect(settings).toContain('result = await aiApi.loadProviderModels(provider.id, taskId)');
    expect(settings).toContain('revision !== settingsLoadRevision || page !== "models" || task !== taskId');
    expect(settings).toContain('state: "loading"');
    expect(settings).toContain('state: "failed"');
    expect(readFileSync("desktop/src/ai-api.ts", "utf8"))
      .toContain('/api/ai-settings/models/${encodeURIComponent(provider)}/${task}');
  });

  it("opens a task Fallback field, focuses it and scrolls it into view", () => {
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toContain("fallbackTaskFromSettingsPage(name)");
    expect(settings).toContain("fallbackOpen = true");
    expect(settings).toContain("focusFallbackField(root)");
    expect(settings).toMatch(/async function refresh\(\)[\s\S]*?render\(\);[\s\S]*?focusFallback = false;/);

    const focus = vi.fn();
    const scrollIntoView = vi.fn();
    const control = { focus };
    const field = { querySelector: vi.fn(() => control), scrollIntoView };
    const root = { querySelector: vi.fn(() => field) };
    expect(focusFallbackField(root as unknown as ParentNode)).toBe(true);
    expect(focus).toHaveBeenCalledOnce();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });

    const disabledFocus = vi.fn();
    const disabledScroll = vi.fn();
    const disabledField = { querySelector: vi.fn(() => null), focus: disabledFocus, scrollIntoView: disabledScroll };
    const disabledRoot = { querySelector: vi.fn(() => disabledField) };
    expect(focusFallbackField(disabledRoot as unknown as ParentNode)).toBe(true);
    expect(disabledFocus).toHaveBeenCalledOnce();
    expect(disabledScroll).toHaveBeenCalledWith({ block: "center" });
  });

  it.each([
    ["models-dictation-fallback", "dictation"],
    ["models-writing-fallback", "writing"],
    ["models-practice-fallback", "practice"],
    ["models-other-fallback", null],
  ] as const)("maps linked page %s to task %s", (page, task) => {
    expect(fallbackTaskFromSettingsPage(page)).toBe(task);
  });

  it("keeps picker option labels ellipsized before a fixed Same model badge", () => {
    const long = structuredClone(view);
    long.tasks.writing.fallbackModels = [{ provider: "openrouter", providerName: "Long connected provider name",
      model: "openai/gpt-oss-120b", name: "A long model display name for this writing task", recommended: false,
      phrase: "", tooltip: "", preview: false, mode: null, sameModel: true }];
    const html = renderModels(long, "writing", null, true);
    expect(html).toContain('<span class="model-option-line"><span class="model-option-label">Long connected provider name · A long model display name for this writing task</span><span class="rec">Same model</span></span>');
    const css = readFileSync("desktop/src/styles.css", "utf8");
    expect(css).toMatch(/\.model-option-label[\s\S]*?text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.model-option-line\s*>\s*\.rec[\s\S]*?flex:\s*none/);
  });

  it("builds Providers with groups, badges, key states, a key menu and the More link", () => {
    const html = renderProviders(view, { menu: "groq", notes: {} });
    expect(html).toContain(">Dictation<");
    expect(html).toContain(">Text<");
    expect(html).toContain("Recommended");
    expect(html.match(/Key added/g)).toHaveLength(2);
    expect(html).toContain(">Add key<");
    expect(html).toContain(">Test<");
    expect(html).toContain(">Replace key<");
    expect(html).toContain(">Remove<");
    expect(html).toContain("More text providers");
    expect(html).not.toContain("More dictation providers");
    expect(html).toContain("Add your API keys. Their models appear in Models.");
    const more = renderMore(view, "Text");
    expect(more).toContain("More text providers");
    expect(more).toContain("Google Gemini");
    expect(more).toContain(">Custom<");
    expect(more).toContain("OpenAI-compatible");
  });

  it("labels a legacy incomplete total and its unavailable unpriced count", () => {
    const html = renderUsage(usage);
    expect(html).toContain("$0.00");
    expect(html).toContain("known total incomplete");
    expect(html).toContain("Unpriced count unavailable");
    expect(html).toContain("1,240");
    expect(formatSpent(380_000)).toBe("$0.38");
    expect(formatSpent(1_000)).toBe("<$0.01");
  });

  it("emits no inline styles, which the app's content policy blocks, and escapes text", () => {
    for (const html of everyScreen()) expect(html).not.toMatch(/\sstyle=/);
    const hostile = structuredClone(view);
    hostile.providers[1]!.name = "<img src=x onerror=alert(1)>";
    expect(renderProviders(hostile, { menu: null, notes: {} })).not.toContain("<img src=x");
  });

  it("gives every listed provider a vendored logo or an explicit letter-tile fallback", () => {
    const expectedIcons: Record<string, (typeof PROVIDER_ICONS)[string]> = {
      "cerebras": { kind: "logo", variant: "color", file: "cerebras-color.svg" },
      "custom": { kind: "tile", glyph: "{ }", small: true },
      "deepseek": { kind: "logo", variant: "color", file: "deepseek-color.svg" },
      "elevenlabs": { kind: "tile", glyph: "E", small: false },
      "gemini-compatible": { kind: "logo", variant: "color", file: "gemini-color.svg" },
      "groq": { kind: "logo", variant: "monochrome", file: "groq.svg" },
      "meta": { kind: "logo", variant: "color", file: "meta-color.svg" },
      "mistral": { kind: "logo", variant: "color", file: "mistral-color.svg" },
      "openai": { kind: "logo", variant: "monochrome", file: "openai.svg" },
      "openrouter": { kind: "logo", variant: "color", file: "openrouter-color.svg" },
      "soniox": { kind: "tile", glyph: "S", small: false },
      "vercel": { kind: "logo", variant: "monochrome", file: "vercel.svg" },
    };
    const css = readFileSync("desktop/src/styles.css", "utf8");
    const providerIds = [...SCREEN_PROVIDERS.map((provider) => provider.id), "custom"].sort();
    expect(Object.keys(PROVIDER_ICONS).sort()).toEqual(providerIds);
    for (const id of providerIds) {
      const icon = PROVIDER_ICONS[id]!;
      expect(icon, id).toEqual(expectedIcons[id]);
      const markup = logo(id);
      expect(markup, id).not.toMatch(/https?:\/\//);
      if (icon.kind === "logo") {
        expect(existsSync(join(process.cwd(), "desktop/public/provider-logos/lobe-icons", icon.file)), id).toBe(true);
        if (icon.variant === "monochrome") {
          expect(markup, id).toContain(`data-icon="${id}"`);
          expect(css, id).toContain(`.settings .logo.lobe-mono[data-icon="${id}"]`);
          expect(css, id).toContain(`url("/provider-logos/lobe-icons/${icon.file}")`);
        } else {
          expect(markup, id).toContain(`/provider-logos/lobe-icons/${icon.file}`);
        }
      } else {
        expect(icon.glyph, id).not.toBe("");
        expect(markup, id).toContain(icon.glyph);
        expect(css, id).toContain(`.logo.p-${id}`);
      }
    }
    expect(readFileSync("desktop/src/ai-icons.ts", "utf8")).not.toMatch(/<svg|data:image/);
  });

  it("shows Key works on the provider row after a key is added", () => {
    const html = renderProviders(view, { menu: null, notes: { groq: "Key works" } });
    expect(html).toContain("Key works");
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toMatch(/notes\[provider\] = "Key works"/);
  });

  it("keeps today's settings in General and Shortcuts under a six-item sidebar with a Block list", () => {
    const html = readFileSync("desktop/settings.html", "utf8");
    const labels = [...html.matchAll(/data-nav="(\w+)">[\s\S]*?<\/svg>([^<]+)</g)].map((match) => match[2]);
    expect(labels).toEqual(["General", "Shortcuts", "Models", "Providers", "Usage", "Block list"]);
    const [, general = "", rest = ""] = html.split(/<main data-page="general">|<main data-page="shortcuts" hidden>/);
    const shortcuts = rest.split('<div id="ai-root"')[0]!;
    for (const id of [
      "check-as-you-type",
      "accessibility", "microphone", "status", "advanced", "server", "open-editor", "version",
    ]) {
      expect(general).toContain(`id="${id}"`);
    }
    // The old "Where gloss is off" group is gone from General: the Block list
    // page owns it, with browsers covered silently (no browser names shown).
    for (const id of ["disabled-programs", "disabled-programs-error"]) {
      expect(general).not.toContain(`id="${id}"`);
    }
    expect(html).not.toContain("Where gloss is off");
    const [, blocklist = ""] = html.split('<main data-page="blocklist" hidden>');
    expect(blocklist).toContain("Block list");
    expect(blocklist).toContain("Blocked by you:");
    for (const id of ["disabled-programs", "disabled-programs-error"]) {
      expect(blocklist).toContain(`id="${id}"`);
    }
    expect(blocklist).not.toContain("Add a program");
    expect(general).toContain('id="server" type="text" inputmode="url" autocomplete="off" spellcheck="false" readonly');
    expect(general).toContain("copy this address into its server settings");
    expect(general.indexOf('id="check-as-you-type"')).toBeLessThan(general.indexOf('id="permissions-heading"'));
    expect(blocklist.indexOf("Blocked by you:")).toBeLessThan(blocklist.indexOf('id="disabled-programs"'));
    for (const id of ["dictation-shortcut", "dictation-key", "dictation-max-duration", "check-key", "reset-shortcuts", "shortcut-error", "key-live"]) {
      expect(shortcuts).toContain(`id="${id}"`);
    }
    expect(html).toContain('src="/src/settings.ts"');
    expect(html).toContain('src="/src/ai-settings.ts"');
  });
});
