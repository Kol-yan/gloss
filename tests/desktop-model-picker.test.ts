// The searchable model picker and the separate Fallback section.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { AiSettingsView } from "@/shared/ai-settings";
import { renderModels } from "../desktop/src/ai-view";
import {
  changedChoice, dedupeModels, filterModels, groupModels, handlePickerKey, isPresetValue,
  nextBackupForPrimary, orderedChoiceKeys, planProbe, positionPicker, PRESET_HELP_LINK, PRESET_HELP_PAGE, renderModelPicker,
  type PickerModel, type PresetField,
} from "../desktop/src/model-picker";

const catalog = { provider: "groq", providerName: "Groq", recommended: false,
  phrase: "", tooltip: "", preview: false, mode: null as null };

function writingView(): AiSettingsView {
  return {
    providers: [
      { id: "groq", name: "Groq", group: "Text", recommended: true, phrase: "",
        tooltip: "", keyAdded: true, more: false, keyPage: "" },
      { id: "openrouter", name: "OpenRouter", group: "Text", recommended: false, phrase: "",
        tooltip: "", keyAdded: true, more: false, keyPage: "" },
    ],
    tasks: {
      dictation: { models: [], fallbackModels: [], selected: null, backup: null },
      writing: {
        models: [
          { ...catalog, model: "openai/gpt-oss-120b", name: "GPT-OSS 120B", recommended: true, phrase: "Fast" },
          { ...catalog, model: "openai/gpt-oss-20b", name: "GPT-OSS 20B" },
        ],
        allModels: [
          { ...catalog, model: "openai/gpt-oss-120b", name: "GPT-OSS 120B", recommended: true, phrase: "Fast", checked: true },
          { ...catalog, model: "openai/gpt-oss-20b", name: "GPT-OSS 20B", checked: true },
          { provider: "groq", providerName: "Groq", model: "llama-3.3-70b", name: "Llama 3.3 70B",
            recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked: false },
          { provider: "openrouter", providerName: "OpenRouter", model: "openai/gpt-oss-120b", name: "GPT-OSS 120B",
            recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked: false },
        ],
        fallbackModels: [],
        selected: { provider: "groq", model: "openai/gpt-oss-120b" },
        backup: null,
      },
      practice: { models: [], fallbackModels: [], selected: null, backup: null },
    },
  } as unknown as AiSettingsView;
}

function sampleModels(): PickerModel[] {
  return [
    { ...catalog, model: "openai/gpt-oss-120b", name: "GPT-OSS 120B", recommended: true, phrase: "Fast", checked: true },
    { ...catalog, model: "openai/gpt-oss-20b", name: "GPT-OSS 20B", checked: true },
    { ...catalog, model: "openai/gpt-oss-20b", name: "GPT-OSS 20B duplicate", checked: true },
    { provider: "openrouter", providerName: "OpenRouter", model: "openai/gpt-oss-120b", name: "GPT-OSS 120B",
      recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked: false },
  ];
}

describe("model picker groups", () => {
  it("orders Recommended, Checked by gloss, then one group per provider, deduped", () => {
    const groups = groupModels(sampleModels());
    expect(groups.map((group) => group.title)).toEqual(["Recommended", "Checked by gloss", "OpenRouter"]);
    expect(groups[1]!.models.map((model) => model.model)).toEqual(["openai/gpt-oss-20b"]);
    expect(groups[2]!.models).toHaveLength(1);
  });

  it("searches across model name, id and provider", () => {
    expect(filterModels(sampleModels(), "llama")).toEqual([]);
    expect(filterModels(sampleModels(), "gpt-oss-120b").map((model) => model.provider)).toEqual(["groq", "openrouter"]);
    expect(filterModels(sampleModels(), "openrouter")).toHaveLength(1);
    expect(filterModels(sampleModels(), "  ")).toHaveLength(4);
  });

  it("drops exact provider and model duplicates but keeps the same model on another provider", () => {
    const deduped = dedupeModels(sampleModels());
    expect(deduped).toHaveLength(3);
    expect(deduped.filter((model) => model.model === "openai/gpt-oss-120b").map((model) => model.provider).sort())
      .toEqual(["groq", "openrouter"]);
  });
});

describe("model picker keyboard", () => {
  it("moves, wraps, selects and closes through the same transitions the controller uses", () => {
    const state = { query: "", active: 0 };
    expect(handlePickerKey(state, "ArrowDown", 3)).toEqual({ kind: "move", active: 1 });
    expect(handlePickerKey({ ...state, active: 2 }, "ArrowDown", 3)).toEqual({ kind: "move", active: 0 });
    expect(handlePickerKey(state, "ArrowUp", 3)).toEqual({ kind: "move", active: 2 });
    expect(handlePickerKey(state, "Home", 3)).toEqual({ kind: "move", active: 0 });
    expect(handlePickerKey({ ...state, active: 1 }, "End", 3)).toEqual({ kind: "move", active: 2 });
    expect(handlePickerKey({ ...state, active: 1 }, "Enter", 3)).toEqual({ kind: "select", active: 1 });
    expect(handlePickerKey(state, "Escape", 3)).toEqual({ kind: "close", refocus: true });
    expect(handlePickerKey(state, "Enter", 0)).toEqual({ kind: "none" });
    expect(handlePickerKey(state, "a", 3)).toEqual({ kind: "none" });
  });

  it("selects the rendered row the keyboard highlights in the fallback picker", () => {
    // The controller reads choices from the rendered DOM order and feeds the
    // highlighted index back into the same order. The None row opens the list.
    const html = renderModels(writingView(), "writing", null, true, false, "");
    const picker = html.slice(html.indexOf('id="ai-fallback-picker"'));
    expect(picker.indexOf('data-choice=""')).toBeLessThan(picker.indexOf('role="group"'));
    const keys = [...picker.matchAll(/data-choice="([^"]*)"/g)].map((match) => match[1]!);
    expect(keys[0]).toBe("");
    expect(keys[1]).toBe("openrouter|openai/gpt-oss-120b");
    expect(keys).not.toContain("groq|openai/gpt-oss-120b");
    const ordered = orderedChoiceKeys(keys.map((key) => ({ dataset: { choice: key } })));
    expect(ordered).toEqual(keys);
    const action = handlePickerKey({ query: "", active: 1 }, "Enter", ordered.length);
    expect(action).toEqual({ kind: "select", active: 1 });
    if (action.kind !== "select") throw new Error("expected a select action");
    const [provider, model] = ordered[action.active]!.split("|");
    expect({ provider, model }).toEqual({ provider: "openrouter", model: "openai/gpt-oss-120b" });
  });

  it("keeps the same model first even when the server sends it last", () => {
    const unsorted = writingView();
    const task = unsorted.tasks.writing;
    task.fallbackModels = [
      { ...catalog, providerName: "Groq", model: "other-model", name: "Other", checked: true },
      { provider: "openrouter", providerName: "OpenRouter", model: "openai/gpt-oss-120b",
        name: "GPT-OSS 120B", recommended: false, phrase: "", tooltip: "",
        preview: false, mode: null, sameModel: true },
    ] as typeof task.fallbackModels;
    const html = renderModels(unsorted, "writing", null, true, false, "");
    const picker = html.slice(html.indexOf('id="ai-fallback-picker"'));
    const keys = [...picker.matchAll(/data-choice="([^"]*)"/g)].map((match) => match[1]!);
    expect(keys[1]).toBe("openrouter|openai/gpt-oss-120b");
  });

  it("caps the popover at about 320px so the search stays visible", () => {
    const viewport = { width: 920, height: 680 };
    const trigger = { top: 100, bottom: 132, left: 300, width: 320 };
    // A 300-row list reports a huge height; the popover still caps at 320.
    expect(positionPicker(trigger, viewport, 2400).maxHeight).toBeLessThanOrEqual(320);
    expect(positionPicker(trigger, viewport, 2400).maxHeight).toBeGreaterThanOrEqual(96);
    // A short list keeps its content height.
    expect(positionPicker(trigger, viewport, 200).maxHeight).toBe(200);
  });

  it("keeps the popover inside the viewport on every axis and opens upward without room below", () => {
    const viewport = { width: 920, height: 680 };
    const trigger = { top: 560, bottom: 592, left: 700, width: 320 };
    const up = positionPicker(trigger, viewport, 320);
    expect(up.up).toBe(true);
    expect(up.top).toBeGreaterThanOrEqual(8);
    expect(up.top + up.maxHeight).toBeLessThanOrEqual(trigger.top - 4 + 1);
    expect(up.left).toBeGreaterThanOrEqual(8);
    expect(up.left + up.width).toBeLessThanOrEqual(920 - 8);
    const down = positionPicker({ top: 100, bottom: 132, left: 300, width: 320 }, viewport, 320);
    expect(down.up).toBe(false);
    expect(down.top).toBe(136);
    expect(down.left).toBe(300);
    expect(down.width).toBe(320);
    const narrow = positionPicker({ top: 100, bottom: 132, left: 600, width: 320 }, { width: 640, height: 680 }, 320);
    expect(narrow.maxHeight).toBeLessThanOrEqual(680 - 16);
    expect(narrow.left + narrow.width).toBeLessThanOrEqual(640 - 8);
  });
});

describe("controller choice decisions", () => {
  const primary = { provider: "groq", model: "openai/gpt-oss-120b" };
  const unchecked = { provider: "groq", model: "llama-3.3-70b" };
  const otherUnchecked = { provider: "openrouter", model: "vendor/model-7" };
  const isUnchecked = (choice: { provider: string; model: string } | null) =>
    !!choice && (choice.model === unchecked.model || choice.model === otherUnchecked.model);

  it("reports exactly which choice changed", () => {
    expect(changedChoice({ primary, backup: null }, { primary: unchecked, backup: null }))
      .toEqual({ primaryChanged: true, backupChanged: false });
    expect(changedChoice({ primary, backup: null }, { primary, backup: otherUnchecked }))
      .toEqual({ primaryChanged: false, backupChanged: true });
    expect(changedChoice({ primary, backup: null }, { primary, backup: null }))
      .toEqual({ primaryChanged: false, backupChanged: false });
  });

  it("probes once for the changed unchecked choice, never for an untouched primary", () => {
    expect(planProbe({ primary, backup: null }, { primary: unchecked, backup: null }, isUnchecked))
      .toEqual(unchecked);
    expect(planProbe({ primary, backup: null }, { primary, backup: null }, isUnchecked)).toBeNull();
    expect(planProbe({ primary, backup: null }, { primary, backup: otherUnchecked }, isUnchecked))
      .toEqual(otherUnchecked);
    expect(planProbe({ primary, backup: null }, { primary, backup: primary }, () => false)).toBeNull();
    // A new primary wins the single probe even when the fallback changed too.
    expect(planProbe({ primary, backup: null }, { primary: unchecked, backup: otherUnchecked }, isUnchecked))
      .toEqual(unchecked);
  });

  it("keeps a same-provider fallback across a main change unless it is the new main", () => {
    const sameProvider = { provider: "groq", model: "openai/gpt-oss-20b" };
    expect(nextBackupForPrimary(sameProvider, unchecked)).toEqual(sameProvider);
    expect(nextBackupForPrimary(unchecked, unchecked)).toBeNull();
    expect(nextBackupForPrimary(null, unchecked)).toBeNull();
  });
});

describe("preset paste field", () => {
  const field: PresetField = { open: false, value: "", error: null };

  it("accepts @preset/slug up to 160 characters", () => {
    expect(isPresetValue("@preset/my-preset")).toBe(true);
    expect(isPresetValue("@preset/a.b_c-9")).toBe(true);
    expect(isPresetValue("  @preset/spaces  ")).toBe(true);
    expect(isPresetValue("preset/no-at")).toBe(false);
    expect(isPresetValue("@preset/")).toBe(false);
    expect(isPresetValue("@preset/has space")).toBe(false);
    expect(isPresetValue("@other/slug")).toBe(false);
    expect(isPresetValue("")).toBe(false);
    expect(isPresetValue(`@preset/${"x".repeat(160)}`)).toBe(false);
    expect(isPresetValue(`@preset/${"x".repeat(152)}`)).toBe(true);
  });

  it("shows Use a preset inside the OpenRouter group for Writing and Practice, both pickers", () => {
    const main = renderModels(writingView(), "writing", null, false, true, "", field);
    expect(main).toContain("Use a preset…");
    expect(main).not.toContain("Your presets");
    const fallback = renderModels(writingView(), "writing", null, true, false, "", field);
    const picker = fallback.slice(fallback.indexOf('id="ai-fallback-picker"'));
    expect(picker).toContain("Use a preset…");
    expect(picker).not.toContain("Your presets");
    const practice = renderModels(writingView(), "practice", null, false, true, "", field);
    expect(practice).toContain("Choose another model");
    expect(practice).toContain("Use a preset…");
  });

  it("hides Use a preset until OpenRouter is connected", () => {
    const disconnected = writingView();
    disconnected.providers.find((provider) => provider.id === "openrouter")!.keyAdded = false;
    expect(renderModels(disconnected, "writing", null, false, true, "", field)).not.toContain("Use a preset…");
    expect(renderModels(disconnected, "writing", null, true, false, "", field)).not.toContain("Use a preset…");
  });

  it("never shows the paste field for Dictation", () => {
    const view = writingView();
    view.tasks.dictation = {
      models: [{ provider: "openrouter", providerName: "OpenRouter", model: "m", name: "M",
        recommended: false, phrase: "", tooltip: "", preview: false, mode: "Live" }],
      fallbackModels: [], selected: { provider: "openrouter", model: "m" }, backup: null,
    };
    expect(renderModels(view, "dictation", null, false, true, "", field)).not.toContain("Use a preset");
    expect(renderModels(view, "dictation", null, true, false, "", field)).not.toContain("Use a preset");
  });

  it("puts Use a preset at the end of the OpenRouter group, not in a separate section", () => {
    const html = renderModels(writingView(), "writing", null, false, true, "", field);
    const picker = html.slice(html.indexOf('id="ai-model-picker"'));
    expect(picker).not.toContain("Your presets");
    expect(picker).not.toContain("model-foot");
    const group = picker.slice(picker.indexOf('aria-label="OpenRouter"'));
    expect(group).toContain("OpenRouter · GPT-OSS 120B");
    expect(group.indexOf("Use a preset…")).toBeGreaterThan(group.indexOf("OpenRouter · GPT-OSS 120B"));
  });

  it("keeps the OpenRouter preset row visible when its models are all checked or filtered out", () => {
    const checked = writingView();
    const all = (checked.tasks.writing as unknown as { allModels: PickerModel[] }).allModels;
    for (const model of all.filter((item) => item.provider === "openrouter")) model.checked = true;
    const html = renderModels(checked, "writing", null, false, true, "", field);
    const picker = html.slice(html.indexOf('id="ai-model-picker"'));
    const group = picker.slice(picker.indexOf('aria-label="OpenRouter"'));
    expect(group).toContain("Use a preset…");
    expect(group).not.toContain("OpenRouter ·");

    const filtered = renderModels(writingView(), "writing", null, false, true, "no-match", field);
    expect(filtered.slice(filtered.indexOf('id="ai-model-picker"'))).toContain("Use a preset…");

    const empty = writingView();
    empty.tasks.writing.models = [];
    (empty.tasks.writing as unknown as { allModels: PickerModel[] }).allModels = [];
    empty.tasks.writing.fallbackModels = [];
    const available = renderModels(empty, "writing", null, false, true, "", field);
    expect(available).toContain("Choose another model");
    expect(available.slice(available.indexOf('id="ai-model-picker"'))).toContain("Use a preset…");
  });

  it("replaces the whole list with the field, its help and a back control", () => {
    const html = renderModelPicker(sampleModels(), "", "", "pick-model", "probe", false,
      { open: true, value: "", error: null });
    expect(html).toContain('id="preset-input"');
    expect(html).toContain("Paste a preset from OpenRouter.");
    expect(html).toContain("Back");
    expect(html).toContain("Use preset");
    expect(html).not.toContain("model-list");
    expect(html).not.toContain("model-search");
    expect(html).not.toContain("model-group-title");
  });

  it("opens the field with help and a system-browser link, never a bare href", () => {
    const html = renderModelPicker([], "", "", "pick-model", "probe", false,
      { open: true, value: "@preset/demo", error: null });
    expect(html).toContain('id="preset-input"');
    expect(html).toContain('value="@preset/demo"');
    expect(html).toContain("Paste a preset from OpenRouter.");
    expect(html).toContain('data-action="open-preset-page"');
    expect(html).toContain(`data-page="${PRESET_HELP_PAGE}"`);
    expect(PRESET_HELP_LINK).toBe("https://openrouter.ai/settings/presets");
    // Any href in the picker would navigate inside the Settings window.
    expect(html).not.toMatch(/href=/);
    const closed = renderModelPicker(sampleModels(), "", "", "pick-model", "probe", false,
      { open: false, value: "", error: null });
    expect(closed).toContain("Use a preset…");
    expect(closed).not.toMatch(/href=/);
  });

  it("keeps an invalid value with a plain reason and probes a valid pasted preset", () => {
    const invalid = renderModelPicker([], "", "", "pick-model", "probe", false,
      { open: true, value: "nope", error: "Use the @preset/slug format, for example @preset/my-preset." });
    expect(invalid).toContain('value="nope"');
    expect(invalid).toContain("Use the @preset/slug format");
    const preset = { provider: "openrouter", model: "@preset/demo" };
    expect(planProbe({ primary: { provider: "groq", model: "m" }, backup: null },
      { primary: preset, backup: null }, () => true)).toEqual(preset);
  });
});

describe("model picker rendering", () => {
  it("keeps the main list short with a Choose another model row", () => {
    const html = renderModels(writingView(), "writing");
    expect(html).toContain("Choose another model");
    expect(html.match(/role="radio"/g)).toHaveLength(2);
    expect(html).toContain('data-action="toggle-models"');
  });

  it("shows a chosen model outside the short list as a selected row", () => {
    const picked = writingView();
    picked.tasks.writing.selected = { provider: "groq", model: "llama-3.3-70b" };
    const html = renderModels(picked, "writing");
    expect(html).toContain("Llama 3.3 70B");
    expect(html).toContain("Not checked");
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  });

  it("keeps Not checked as a quiet caption and puts the check result on its own line", () => {
    const picked = writingView();
    picked.tasks.writing.selected = { provider: "groq", model: "llama-3.3-70b" };
    const all = (picked.tasks.writing as unknown as { allModels: PickerModel[] }).allModels;
    all[2]!.checkResult = { ok: true, message: "Works" };
    const html = renderModels(picked, "writing");
    expect(html).toMatch(/<span class="tag">Not checked<\/span><\/div>\s*<div class="check-result"><span class="rec">Works<\/span><\/div>/);
    expect(html).not.toContain("Not checked. Works");
    const failed = writingView();
    failed.tasks.writing.selected = { provider: "groq", model: "llama-3.3-70b" };
    const failedAll = (failed.tasks.writing as unknown as { allModels: PickerModel[] }).allModels;
    failedAll[2]!.checkResult = { ok: false, message: "Did not answer in the format gloss needs" };
    const failedHtml = renderModels(failed, "writing");
    expect(failedHtml).toContain('<div class="check-result">Did not answer in the format gloss needs</div>');
    expect(failedHtml).not.toContain("Not checked. Did not answer");
  });

  it("shows Fallback as its own section with the owner line and None by default", () => {
    const html = renderModels(writingView(), "writing");
    expect(html).toContain('<section class="fallback-section"');
    expect(html).toContain("If the main model hits a limit or stops answering, gloss sends that request to this model.");
    expect(html).not.toContain("Connect another provider to add a fallback");
    expect(html).toContain(">None<");
  });

  it("keeps the focus target on a disabled Fallback section", () => {
    const single = writingView();
    const all = (single.tasks.writing as unknown as { allModels: PickerModel[] }).allModels;
    (single.tasks.writing as unknown as { allModels: PickerModel[] }).allModels = [all[0]!];
    single.tasks.writing.models = [all[0]!];
    single.tasks.writing.fallbackModels = [];
    const html = renderModels(single, "writing");
    const section = html.slice(html.indexOf('id="ai-fallback-field"'));
    expect(section).toMatch(/^id="ai-fallback-field" tabindex="-1"/);
    expect(readFileSync("desktop/src/fallback-field.ts", "utf8")).toContain('querySelector<HTMLElement>("#ai-fallback-field")');
  });

  it("disables the Fallback section while one model is available", () => {
    const single = writingView();
    (single.tasks.writing as unknown as { allModels: PickerModel[] }).allModels =
      (single.tasks.writing as unknown as { allModels: PickerModel[] }).allModels.slice(0, 1);
    const html = renderModels(single, "writing");
    expect(html).toContain("is-disabled");
    const section = html.slice(html.indexOf("fallback-section"));
    expect(section).not.toContain('aria-disabled="true"');
    expect(html).toContain("Add another model or provider to use a fallback");
    expect(html).toContain('data-page="providers"');
  });

  it("renders a searchable grouped picker with status badges", () => {
    const html = renderModels(writingView(), "writing", null, false, true, "");
    expect(html).toContain('type="search"');
    expect(html).toContain("Recommended");
    expect(html).toContain("Checked by gloss");
    expect(html).toContain("Not checked");
    const searched = renderModels(writingView(), "writing", null, false, true, "llama");
    const picker = searched.slice(searched.indexOf('id="ai-model-picker"'));
    expect(picker).toContain("Llama 3.3 70B");
    expect(picker).not.toContain("GPT-OSS 120B");
    const empty = renderModelPicker([], "", "zzz", "pick-model", "probe");
    expect(empty).toContain("No models match this search.");
  });

  it("keeps the checked settings rows visible while provider catalogs load or fail", () => {
    const loading = renderModels(writingView(), "writing", null, false, true, "", null, [
      { provider: "openrouter", providerName: "OpenRouter", state: "loading" },
      { provider: "groq", providerName: "Groq", state: "loading" },
    ]);
    expect(loading).toContain("GPT-OSS 120B");
    expect(loading).toContain("Recommended");
    expect(loading).toContain('role="status" data-provider="openrouter">Loading OpenRouter models…');
    expect(loading).toContain('role="status" data-provider="groq">Loading Groq models…');
    expect(loading).not.toContain("Could not load more models");

    const failed = renderModels(writingView(), "writing", null, false, true, "", null, [
      { provider: "openrouter", providerName: "OpenRouter", state: "failed" },
    ]);
    expect(failed).toContain("Could not load more models from OpenRouter.");
  });

  it("ticks the selected option like the reference picker", () => {
    const html = renderModels(writingView(), "writing", null, false, true, "");
    const picker = html.slice(html.indexOf('id="ai-model-picker"'));
    expect(picker).toContain('<span class="tick" aria-hidden="true">✓</span>');
    const fallback = renderModels(writingView(), "writing", null, true, false, "");
    expect(fallback.slice(fallback.indexOf('id="ai-fallback-picker"')))
      .toContain('<span class="tick" aria-hidden="true">✓</span><span class="model-option-label">None</span>');
  });
  it("marks the same model on another provider and puts Works on its own line under Not checked", () => {
    const html = renderModels(writingView(), "writing", null, true, false, "");
    expect(html).toContain("Same model");
    const view = writingView();
    const all = (view.tasks.writing as unknown as { allModels: PickerModel[] }).allModels;
    all[2]!.checkResult = { ok: true, message: "Works" };
    all[3]!.checkResult = { ok: false, message: "Did not answer in the format gloss needs" };
    const probed = renderModels(view, "writing", null, true, false, "");
    // The quiet caption ends the name line; the result starts its own line.
    expect(probed).toContain('<span class="tag">Not checked</span></span><span class="model-option-result ok">Works</span>');
    expect(probed).toContain('<span class="model-option-result">Did not answer in the format gloss needs</span>');
    expect(probed).not.toContain("Not checked. Works");
    expect(probed).not.toContain("Not checked Works");
    // The probe result never erases the unchecked identity.
    expect(probed.match(/Not checked/g)!.length).toBeGreaterThanOrEqual(2);
  });
});

describe("model picker styles", () => {
  it("pins the picker to the viewport with an inner scroll and upward opening", () => {
    const css = readFileSync("desktop/src/styles.css", "utf8");
    expect(css).toMatch(/\.model-picker[^\{]*\{[^}]*position:\s*fixed/);
    expect(css).toMatch(/\.model-picker\[data-up="true"\]/);
    expect(css).toMatch(/\.model-list[^\{]*\{[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/\.model-option-label[^\{]*\{[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.model-option\s+\.tick/);
    expect(css).toMatch(/\.model-search[^\{]*\{[^}]*border:\s*1\.5px solid/);
    expect(css).toMatch(/\.model-search:focus[^\{]*\{[^}]*border-color:\s*var\(--accent\)/);
    // Group headers stay visible while a long group scrolls.
    expect(css).toMatch(/\.model-group-title[^\{]*\{[^}]*position:\s*sticky/);
    expect(css).toMatch(/\.model-group-title[^\{]*\{[^}]*background:\s*var\(--card\)/);
    expect(css).toMatch(/\.model-option-result[^\{]*\{/);
    expect(css).toMatch(/\.mname-text[^\{]*\{[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.fallback-section\.is-disabled/);
    expect(css).not.toMatch(/\.is-disabled[^\{]*\.link[^\{]*\{[^}]*pointer-events/);
  });
});

describe("shot harness plan", () => {
  it("lists every picker state for both viewports without opening a browser", () => {
    const out = execFileSync("node_modules/.bin/tsx", ["tests/desktop-model-picker-shots.ts", "--list"], {
      encoding: "utf8", timeout: 60000,
    });
    const lines = out.trim().split("\n");
    expect(lines).toHaveLength(20);
    expect(lines.every((line) => line.startsWith("A-model-picker-"))).toBe(true);
    for (const state of ["greyed-one-model", "picker-open-search", "dictation-fallback-up",
      "openrouter-300-scrolled", "chosen-not-checked", "preset-field"]) {
      expect(lines.filter((line) => line.includes(state))).toHaveLength(2);
    }
    expect(lines.every((line) => line.endsWith(".png"))).toBe(true);
  }, 60000);
});
