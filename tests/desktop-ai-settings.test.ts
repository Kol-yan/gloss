import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AiSettingsView, AiUsageOperationRow, AiUsageView } from "@/shared/ai-settings";
import { PROVIDER_ICONS } from "../desktop/src/ai-icons";
import {
  failedAddKeyState, renderAddKey, renderDictationModel, renderModels, renderProviders,
  renderUsage, speechLength, TASKS, usageDetails,
} from "../desktop/src/ai-view";
import { logo, providerProblem, providerRow, renderProviderWindow } from "../desktop/src/provider-rows";
import { dedupeModels, handlePickerKey, isPresetValue, planProbe, renderModelPicker } from "../desktop/src/model-picker";
import { SCREEN_PROVIDERS } from "../src/server/models/screen-providers";
import { focusFallbackField } from "../desktop/src/fallback-field";
import { fallbackTaskFromSettingsPage } from "../src/shared/suggestions/ui/fallback-link";

const view: AiSettingsView = {
  providers: [
    { id: "meta", name: "Meta", group: "Dictation", recommended: false, serves: "Dictation", phrase: "Live speech to text",
      tooltip: "Meta's speech and text models.", keyAdded: true, more: false, keyPage: "dev.meta.ai" },
    { id: "groq", name: "Groq", group: "Text", recommended: true, serves: "Text", phrase: "Fast text inference",
      tooltip: "Free plan without a card. Daily limits apply.", keyAdded: true, more: false, keyPage: "console.groq.com/keys" },
    { id: "openrouter", name: "OpenRouter", group: "Text", recommended: false, serves: "Text · Dictation", phrase: "Routes to many providers",
      tooltip: "One key reaches many models.", keyAdded: false, more: false, keyPage: "openrouter.ai/settings/keys" },
    { id: "gemini-compatible", name: "Google Gemini", group: "Text", recommended: false, serves: "", phrase: "",
      tooltip: "Gemini.", keyAdded: false, more: true, keyPage: "aistudio.google.com/apikey" },
    { id: "custom", name: "OpenAI Compatible", group: "Text", recommended: false, serves: "Text", phrase: "Your own address",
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
        { provider: "groq", providerName: "Groq", model: "openai/gpt-oss-120b", name: "GPT-OSS 120B", recommended: true, recommendedPlace: 0,
          phrase: "500 tokens per second", tooltip: "", preview: false, mode: null },
        { provider: "groq", providerName: "Groq", model: "openai/gpt-oss-20b", name: "GPT-OSS 20B", recommended: false, recommendedPlace: 1,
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

// Per operation: 3 attempts, 2 answers, 1 with token counts (the average is the full 2,000).
const operations: AiUsageOperationRow[] = [
  { role: "proofread", roleName: "Check text", provider: "groq", providerName: "Groq", requests: 3, answers: 2,
    measuredResponses: 1, fallbackSwitches: 0, inputTokens: 1700, cacheReadTokens: 1200, outputTokens: 300,
    reasoningTokens: 50, averageTokens: 2000 },
  { role: "dictation_cleanup", roleName: "Dictation cleanup", provider: "openrouter", providerName: "OpenRouter",
    requests: 1, answers: 1, measuredResponses: 1, fallbackSwitches: 1, inputTokens: 600, cacheReadTokens: 0,
    outputTokens: 150, reasoningTokens: 0, averageTokens: 750 },
];
const withOperations: AiUsageView = { ...usage, operations };

it("places the current Dictation model verdict beside a single picker chevron", () => {
  const model = view.tasks.writing.selected!;
  const preset = { open: false, value: "", error: null };
  const verdict = { choice: model, result: { ok: false, message: "The provider did not answer." } };
  const html = renderDictationModel(view, null, null, false, true, "", preset, [], new Map(), verdict);
  expect(html).toContain("GPT-OSS 120B");
  expect(html).toContain('aria-selected="true" class="model-option" data-action="pick-model" data-choice=""');
  expect(html).toContain("Did not answer");
  expect(html).not.toContain("Muse Voice Transcribe");
  expect(html.match(/class="select-chevron"/g)).toHaveLength(1);
  expect(renderModels(view, "writing").match(/class="select-chevron"/g)).toHaveLength(1);
  const dedicated = renderDictationModel(view, view.tasks.writing.models[1], null, false, false, "", preset, [], new Map(), verdict);
  expect(dedicated).toContain("GPT-OSS 20B");
  expect(dedicated).not.toContain("Did not answer");
});

function everyScreen(): string[] {
  return [
    ...TASKS.map((task) => renderModels(view, task.id)),
    renderProviders(view, { menu: "groq", notes: {} }),
    renderAddKey(view.providers[1]!, { provider: "groq", error: "That key did not work.", busy: false, key: "temporary-invalid-entry" }),
    renderAddKey(view.providers[4]!, { provider: "custom", error: null, busy: false }),
    renderProviderWindow(view.providers, { from: "providers" }),
    renderProviderWindow(view.providers, { from: "models", kind: "Text" }),
    renderUsage(usage),
    renderUsage(withOperations),
  ];
}

// What a person can read on the screen: tooltips are dropped on purpose.
function visibleText(html: string): string {
  return html
    .replace(/<span class="tb"[^>]*>[\s\S]*?<\/span>/g, "")
    .replace(/ aria-label="[^"]*"/g, "")
    .replace(/<[^>]+>/g, " ");
}

describe("the copied usage details", () => {
  const details = (rows: AiUsageOperationRow[]) => usageDetails({ ...usage, operations: rows }, null);

  it("give every figure behind the page as text", () => {
    expect(usageDetails({ ...withOperations, answeredFromMemory: 7,
      tasks: [{ task: "writing", costMicros: 0, requests: 1243, priceUnknown: true, unpricedRequests: null }] },
    "gloss 1.0.0 (build 12), macOS")).toBe(`gloss usage, November 2026
gloss 1.0.0 (build 12), macOS

Estimated cost: Unknown
Some requests came without a price.
Counted from published prices. Your provider's bill is the real charge.

Tasks
Writing: Unknown, 1,243 requests, some without a price

Providers (a request that moved to the fallback counts once for each)
Groq: $0.00, 1,240 requests
OpenRouter: Unknown, 3 requests, some without a price

Requests (average tokens are input plus output for one answer)
Check text, Groq: 3 requests; 2 answers; tokens: 1,700 input, 1,200 cached, 300 output (50 of them reasoning), 2,000 on average, not counted for 2 requests
Dictation cleanup, OpenRouter: 1 request; 1 as fallback; tokens: 600 input, 0 cached, 150 output, 750 on average

Answered from memory: 7 sentences`);
  });

  it("say unknown, not zero, where the provider sent no token counts", () => {
    const none = details([{ ...operations[0]!, answers: 0, measuredResponses: 0,
      inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0, averageTokens: null }]);
    expect(none).toContain("Check text, Groq: 3 requests; 0 answers; tokens unknown");
  });

  it("work for an engine that sends no operations", () => {
    expect(usageDetails(usage, null)).not.toContain("Requests (");
    expect(details([])).toBe(usageDetails(usage, null));
  });
});

describe("AI pages of the settings window", () => {
  it("never show free, paid, card or Disconnect outside a tooltip", () => {
    for (const html of everyScreen()) {
      const text = visibleText(html);
      expect(text).not.toMatch(/\b(free|paid|card)\b/i);
      expect(text).not.toMatch(/\bdisconnect\b/i);
    }
    // The same words stay available in a tooltip: the provider's description
    // stands behind the "?" of its key window.
    expect(renderAddKey(view.providers[1]!, { provider: "groq", error: null, busy: false })).toContain("Free plan without a card");
    // The OpenRouter row shows what it serves with the two kind icons.
    const page = renderProviders(view, { menu: null, notes: {} });
    expect(page).toContain('aria-label="Text models"');
    expect(page).toContain('aria-label="Dictation models"');
    expect(page).not.toContain("Text \u00b7 Dictation");
    for (const file of ["ai-view.ts", "ai-settings.ts", "ai-api.ts", "ai-icons.ts"]) {
      // The stylesheet classes "card", "model-card" and "usage-card" are not words on the screen.
      const source = readFileSync(`desktop/src/${file}`, "utf8").replace(/card/g, "");
      expect(source).not.toMatch(/\b(free|paid|disconnect)\b/i);
    }
  });

  it("asks for one API key and never for a field that guesses the provider", () => {
    const own = renderAddKey(view.providers[1]!, { provider: "groq", error: null, busy: false });
    expect(own.match(/<input/g)).toHaveLength(1);
    expect(own).toContain("API key");
    expect(own).toContain("Get a key on console.groq.com \u2197");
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

  it("shows the empty states for Models and Usage", () => {
    const empty = structuredClone(view);
    empty.providers.forEach((provider) => { provider.keyAdded = false; });
    empty.tasks.dictation.models = [];
    empty.tasks.dictation.selected = null;
    const models = renderModels(empty, "dictation");
    expect(models).toContain("No models yet");
    expect(models).toContain("Add provider");
    expect(models).not.toContain('role="radio"');

    const noUsage = renderUsage({ month: "2026-11", rows: [] });
    expect(noUsage).toContain("No usage this month yet");
    expect(noUsage).not.toContain("Who you pay");
  });

  it("keeps a saved fallback visible before its provider catalog loads", () => {
    const saved = structuredClone(view);
    saved.tasks.writing.backup = { provider: "openrouter", model: "vendor/model-7" };
    saved.tasks.writing.fallbackModels = [];
    const html = renderModels(saved, "writing");
    expect(html).toContain("vendor/model-7");
    expect(html).not.toContain("No fallback");
  });

  it("builds Models with a title, tabs, radio rows and a Fallback section", () => {
    const dictation = renderModels(view, "dictation");
    expect(TASKS.map((task) => task.label)).toEqual(["Dictation", "Writing", "Practice", "Answers"]);
    // A server without the Answers choice shows no such tab.
    expect(dictation).not.toContain(">Answers<");
    expect(dictation).toContain("models-head");
    // One title with one "?" that explains every tab that is shown.
    expect(dictation).toMatch(/^<div class="top"><h2 class="title">Models<span class="q below"/);
    const about = /aria-label="([^"]+)"/.exec(dictation)![1]!.split("\n");
    expect(about.map((line) => line.split(" ")[0])).toEqual(["Dictation", "Writing", "Practice"]);
    const answers = structuredClone(view);
    answers.tasks.answers = answers.tasks.practice;
    expect(renderModels(answers, "writing")).toContain("Answers checks what you write in Practice.");
    expect(dictation.slice(dictation.indexOf("models-head"), dictation.indexOf("ai-model-card"))).not.toContain('class="q');
    expect(dictation).not.toContain("<p class=\"sub\">");
    expect(dictation).not.toContain("Not checked");
    expect(dictation).not.toContain("Same model");
    expect(dictation).toContain("Live");
    expect(dictation).toContain("Test");
    expect(dictation).not.toContain("OpenRouter \u00b7");
    expect(dictation).toContain('data-action="add-provider" aria-haspopup="dialog">Add provider</button>');
    expect(dictation).toContain("Fallback");
    expect(dictation).toContain("Used when the main model hits a limit or stops answering.");
    const writing = renderModels(view, "writing");
    expect(writing).not.toContain("Test");
    expect(writing).toContain("Recommended");
    expect(writing).toContain(">Browse all 2</button>");
    expect(writing.match(/role="radio"/g)).toHaveLength(2);
    expect(writing.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(writing).toContain("No fallback");
    const selected = structuredClone(view);
    selected.tasks.writing.backup = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    expect(renderModels(selected, "writing")).toContain("GPT-OSS 120B");
    // No connected provider serves Practice: the empty card names the task.
    const emptyPractice = structuredClone(view);
    emptyPractice.providers.find((provider) => provider.id === "groq")!.keyAdded = false;
    const practice = renderModels(emptyPractice, "practice");
    expect(practice).toContain("No Practice models yet");
    expect(practice).toContain('data-action="add-provider" aria-haspopup="dialog">Add provider</button>');
  });

  it("routes Test through the selected provider's key test with the model name", () => {
    const dictation = renderModels(view, "dictation");
    expect(dictation).toMatch(/data-action="test-model" data-provider="meta" data-model="[^"]+"/);
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toMatch(/case "test-model"[\s\S]*?aiApi\.testKey\(owner, model\)/);
  });

  it("keeps a refused key in the provider's row until it works, and marks Providers", () => {
    const groq = { ...view.providers.find((provider) => provider.id === "groq")!, keyAdded: true };
    const refused = providerRow(groq, false, null, providerProblem("That key did not work."));
    expect(refused).toContain('data-severity="error"');
    expect(refused).toContain('<span class="st-text">Key not accepted</span>');
    expect(refused).toContain('data-action="replace-key"');
    expect(refused).toContain('aria-label="Replace the Groq key">Replace</button>');
    expect(refused).not.toContain("Key added");
    // No menu and no "?" in a refused row: Replace says what to do.
    expect(refused).not.toContain('data-action="menu"');
    expect(refused.match(/class="q"/g)).toBeNull();
    const unfinished = providerRow(groq, false, null, providerProblem("This provider is unreachable right now."));
    expect(unfinished).toContain('data-severity="warn"');
    expect(unfinished).toContain('<span class="st-text">Test didn\'t finish</span>');
    expect(unfinished).toContain('data-action="test-key" data-provider="groq">Try again</button>');
    // An unfinished test keeps the menu.
    expect(unfinished).toContain('data-action="menu" data-provider="groq"');
    const source = readFileSync("desktop/src/ai-settings.ts", "utf8");
    // A refusal in a real check reaches the row through the app's own record.
    expect(source).toContain('overview.problem?.kind === "key_rejected"');
    expect(source).toMatch(/markSection\("providers"/);
    expect(readFileSync("desktop/src-tauri/src/state.rs", "utf8")).toContain("problem: crate::problem::json(),");
  });

  it("does not choose a model when its ? or a button inside its row is used", () => {
    const source = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(source).toContain('if (source.closest?.(".q")) return;');
    expect(source).toContain("row === event.target");
  });

  it("opens preset help through the system browser and Escape returns to the list", () => {
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toMatch(/case "open-preset-page"[\s\S]*?aiApi\.openKeyPage\(page\)/);
    expect(settings).toMatch(/event\.key === "Escape" && presetOpen/);
  });

  it("keeps catalog models across a checked choice saved while list GETs are pending", () => {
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
    const saved = [{ provider: "groq", providerName: "Groq", model: "openai/gpt-oss-120b",
      name: "GPT-OSS 120B", recommended: false, phrase: "", tooltip: "", preview: false, mode: null }];
    const merged = dedupeModels([...saved, ...catalog]);
    expect(merged.map((model) => `${model.provider}|${model.model}`)).toEqual(
      expect.arrayContaining(["groq|openai/gpt-oss-120b", "openrouter|openai/gpt-oss-20b"]));
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toMatch(/const generation = \+\+chooseGeneration;[\s\S]*?if \(generation !== chooseGeneration\) return;/);
    expect(settings).toContain("view = withProviderModels(next)");
  });

  it("returns from the preset subview to the picker list on Escape from any child control", () => {
    const open = renderModelPicker([], "", "", "pick-model", "ai-model-picker",
      false, { open: true, value: "", error: null }, []);
    expect(open).toContain('class="preset-input"');
    expect(open).toContain('placeholder="@preset/name"');
    expect(open).toContain('data-action="open-preset-page"');
    expect(open).toContain('data-action="toggle-preset"');
    expect(open).not.toContain("<a href");
    expect(isPresetValue("@preset/my-preset")).toBe(true);
    expect(isPresetValue("not a preset")).toBe(false);
    const list = renderModelPicker(
      [{ provider: "openrouter", providerName: "OpenRouter", model: "m", name: "M",
        recommended: false, phrase: "", tooltip: "", preview: false, mode: null }],
      "openrouter|m", "", "pick-model", "ai-model-picker",
      false, { open: false, value: "@preset/my-preset", error: null },
      [{ provider: "openrouter", providerName: "OpenRouter", state: "loading" }]);
    expect(list).toContain("Use a preset\u2026");
    expect(list).not.toContain('class="preset-input"');
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toContain('event.key === "Escape" && presetOpen && (event.target as HTMLElement).closest(".model-picker")');
    expect(handlePickerKey({ query: "", active: 0 }, "Escape", 3)).toEqual({ kind: "close", refocus: true });
  });

  it("renders saved settings before loading provider lists and rejects stale list responses", () => {
    const settings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(settings).toMatch(/view = withProviderModels\(nextView\);[\s\S]*?render\([^)]*\);[\s\S]*?void loadProviderModelsForTask\(nextView, modelTask\(\), revision\)/);
    expect(settings).toContain('result = await aiApi.loadProviderModels(provider.id, taskId)');
    expect(settings).toContain('revision !== settingsLoadRevision || (page !== "models" && page !== "dictation") || modelTask() !== taskId');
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
    expect(settings).toMatch(/async function refresh\([^)]*\)[\s\S]*?render\([^)]*\);[\s\S]*?focusFallback = false;/);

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

  it("builds Providers with Connected and Available, badges, key states, a key menu and the More link", () => {
    // A recommended provider without a key carries the badge on the page.
    const flagged = structuredClone(view);
    flagged.providers.find((provider) => provider.id === "openrouter")!.recommended = true;
    const html = renderProviders(flagged, { menu: "groq", notes: {} });
    expect(html).toContain(">Connected<");
    expect(html).toContain(">Available<");
    expect(html).toContain("Recommended");
    // A saved key stands in Connected with its menu, never as "Key added".
    expect(html).not.toContain("Key added");
    expect(html).toContain('data-action="menu" data-provider="groq"');
    expect(html).toContain('data-action="menu" data-provider="meta"');
    expect(html).toContain(">Add key<");
    expect(html).toContain(">Test<");
    expect(html).toContain(">Replace key<");
    expect(html).toContain(">Remove<");
    expect(html).toContain('data-action="more" aria-haspopup="dialog"');
    expect(html).toContain("<b>More providers</b>");
    expect(html).not.toContain("data-group=");
    expect(html).not.toContain("More text providers");
    expect(html).not.toContain("More dictation providers");
    const more = renderProviderWindow(view.providers, { from: "providers" });
    expect(more).toContain("<span id=\"pop-title\">More providers</span>");
    expect(more).toContain("Google Gemini");
    expect(more).toContain(">Your own server<");
    expect(more).toContain("OpenAI Compatible");
    expect(more.indexOf("Google Gemini")).toBeLessThan(more.indexOf("Your own server"));
    expect(more.indexOf("Your own server")).toBeLessThan(more.indexOf("OpenAI Compatible"));
  });

  it("shows what a provider serves with the kind icons, once per row", () => {
    const openrouter = view.providers.find((provider) => provider.id === "openrouter")!;
    const row = providerRow(openrouter, false, null);
    expect(row).toContain('aria-label="Text models"');
    expect(row).toContain('aria-label="Dictation models"');
    expect(row).not.toContain('Text · Dictation');
    const html = renderProviders(view, { menu: null, notes: {} });
    expect(html.split('aria-label="Text models"')).toHaveLength(3);
    expect(html.split('aria-label="Dictation models"')).toHaveLength(3);
  });

  it("emits no inline styles, which the app's content policy blocks, and escapes text", () => {
    for (const html of everyScreen()) expect(html).not.toMatch(/\sstyle=/);
    const hostile = structuredClone(view);
    hostile.providers[1]!.name = "<img src=x onerror=alert(1)>";
    expect(renderProviders(hostile, { menu: null, notes: {} })).not.toContain("<img src=x");
    expect(renderUsage({ ...usage, rows: [{ ...usage.rows[0]!, providerName: "<img src=x onerror=alert(1)>" }] })).not.toContain("<img src=x");
  });

  it("gives every listed provider a vendored logo or an explicit letter-tile fallback", () => {
    const expectedIcons: Record<string, (typeof PROVIDER_ICONS)[string]> = {
      "cerebras": { kind: "logo", variant: "color", file: "cerebras-color.svg" },
      "custom": { kind: "line", icon: "link" },
      "deepseek": { kind: "logo", variant: "color", file: "deepseek-color.svg" },
      "elevenlabs": { kind: "tile", glyph: "E" },
      "gemini-compatible": { kind: "logo", variant: "color", file: "gemini-color.svg" },
      "groq": { kind: "logo", variant: "monochrome", file: "groq.svg" },
      "local": { kind: "line", icon: "computer" },
      "meta": { kind: "logo", variant: "color", file: "meta-color.svg" },
      "mistral": { kind: "logo", variant: "color", file: "mistral-color.svg" },
      "openai": { kind: "logo", variant: "monochrome", file: "openai.svg" },
      "openrouter": { kind: "logo", variant: "color", file: "openrouter-color.svg" },
      "soniox": { kind: "tile", glyph: "S" },
      "vercel": { kind: "logo", variant: "monochrome", file: "vercel.svg" },
    };
    const css = readFileSync("desktop/src/styles.css", "utf8");
    const providerIds = [...SCREEN_PROVIDERS.map((provider) => provider.id), "custom", "local"].sort();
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
      } else if (icon.kind === "line") {
        // The own server has no brand: a line drawing in a shared style.
        expect(markup, id).toContain(`class="logo p-${id} own"`);
        expect(css, id).toContain(".logo.own");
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
    expect(settings).toContain("notes[provider] = works(provider);");
    expect(settings).toContain('provider === LOCAL_PROVIDER ? "Works" : "Key works"');
  });

  it("puts Dictation after Shortcuts in the settings sidebar", () => {
    const html = readFileSync("desktop/settings.html", "utf8");
    const labels = [...html.matchAll(/data-nav="(\w+)">[\s\S]*?<\/svg>([^<]+)</g)].map((match) => match[2]);
    expect(labels).toEqual(["General", "Shortcuts", "Dictation", "Models", "Providers", "Usage", "Dictionary", "Block list"]);
    expect(html).toContain('src="/src/settings.ts"');
    expect(html).toContain('src="/src/ai-settings.ts"');
  });
});

describe("the length of dictation in the copied details", () => {
  const row = (audioSeconds?: number, audioUnknownRequests = 0): AiUsageOperationRow =>
    ({ ...operations[0]!, role: "dictation_stream_asr", roleName: "Live dictation", audioSeconds, audioUnknownRequests });

  it.each([
    [row(192.4), "3 min 12 s of speech"],
    [row(8), "8 s of speech"],
    [row(7260), "2 h 1 min of speech"],
    [row(60, 4), "at least 1 min of speech"],
    [row(0, 4), ""],
    [row(undefined), ""],
  ])("reads %#", (operation, text) => {
    expect(speechLength(operation)).toBe(text);
    const details = usageDetails({ ...usage, operations: [operation] }, null);
    if (text) expect(details).toContain(`; ${text}; `);
    else expect(details).not.toContain("of speech");
  });
});
