// The searchable model picker and the separate Fallback section.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AiSettingsView } from "@/shared/ai-settings";
import {
  modelsHaveProblem, renderModels, renderUsage, taskFailures, usageMonth, type ModelStatus,
} from "../desktop/src/ai-view";
import { statusLineFor } from "@/shared/suggestions/ui/status-line";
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
      { id: "groq", name: "Groq", group: "Text", recommended: true, serves: "Text", phrase: "",
        tooltip: "", keyAdded: true, more: false, keyPage: "" },
      { id: "openrouter", name: "OpenRouter", group: "Text", recommended: false, serves: "Text · Dictation", phrase: "",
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
  it("groups by provider in the fixed provider order, deduped, suggested models first inside a group", () => {
    const groups = groupModels(sampleModels());
    expect(groups.map((group) => group.provider)).toEqual(["openrouter", "groq"]);
    const groq = groups.find((group) => group.provider === "groq")!;
    expect(groq.models[0]!.recommended).toBe(true);
    expect(groq.models.map((model) => model.model))
      .toEqual(["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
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

  it("orders unnamed providers A to Z by title, whatever models they carry", () => {
    const models: PickerModel[] = [
      { provider: "zeta", providerName: "Zeta", model: "z-1", name: "Z One",
        recommended: false, phrase: "", tooltip: "", preview: false, mode: null },
      { provider: "alpha", providerName: "Alpha", model: "a-1", name: "A One",
        recommended: false, phrase: "", tooltip: "", preview: false, mode: null },
      { provider: "mid", providerName: "Mid", model: "m-1", name: "M One",
        recommended: true, phrase: "Fast", tooltip: "", preview: false, mode: null },
    ];
    expect(groupModels(models).map((group) => group.title)).toEqual(["Alpha", "Mid", "Zeta"]);
  });

  it("puts the count right after the group name", () => {
    const html = renderModelPicker(sampleModels(), "", "", "pick-model", "probe");
    expect(html).toMatch(/<span class="gname">Groq<\/span><span class="count">2<\/span>/);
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
    const html = renderModels(writingView(), "writing", null, true, false, "");
    const picker = html.slice(html.indexOf('id="ai-fallback-picker"'));
    expect(picker.indexOf('data-choice=""')).toBeLessThan(picker.indexOf('role="group"'));
    const keys = [...picker.matchAll(/data-choice="([^"]*)"/g)].map((match) => match[1]!);
    expect(keys[0]).toBe("");
    // OpenRouter groups come before Groq in the fixed provider order.
    expect(keys[1]).toBe("openrouter|openai/gpt-oss-120b");
    expect(keys).toContain("groq|llama-3.3-70b");
    expect(keys).not.toContain("groq|openai/gpt-oss-120b");
    const ordered = orderedChoiceKeys(keys.map((key) => ({ dataset: { choice: key } })));
    expect(ordered).toEqual(keys);
    const action = handlePickerKey({ query: "", active: 1 }, "Enter", ordered.length);
    expect(action).toEqual({ kind: "select", active: 1 });
    if (action.kind !== "select") throw new Error("expected a select action");
    const [provider, model] = ordered[action.active]!.split("|");
    expect({ provider, model }).toEqual({ provider: "openrouter", model: "openai/gpt-oss-120b" });
  });

  it("width equals the column width for the main and the Fallback picker", () => {
    const column = { left: 200, width: 320 };
    const viewport = { width: 920, height: 680 };
    const main = positionPicker({ top: 100, bottom: 132 }, column, 0, viewport, 400);
    expect(main.width).toBe(320);
    expect(main.left).toBe(200);
    const fallback = positionPicker({ top: 400, bottom: 432 }, column, 0, viewport, 400, { keepTrigger: true });
    expect(fallback.width).toBe(320);
    expect(fallback.width).toBe(main.width);
  });

  it("clamps width to the viewport minus margins", () => {
    const geometry = positionPicker({ top: 100, bottom: 132 }, { left: 0, width: 800 },
      0, { width: 640, height: 680 }, 400);
    expect(geometry.width).toBe(640 - 16);
    expect(geometry.left).toBe(8);
  });

  it("opens below when 400 px fit, above when only the top fits, anchored by bottom", () => {
    const viewport = { width: 920, height: 680 };
    const down = positionPicker({ top: 100, bottom: 132 }, { left: 200, width: 320 }, 0, viewport, 400);
    expect(down.placement).toBe("below");
    expect(down.top).toBe(136);
    expect(down.bottom).toBeNull();
    const up = positionPicker({ top: 560, bottom: 592 }, { left: 200, width: 320 }, 0, viewport, 400);
    expect(up.placement).toBe("above");
    expect(up.up).toBe(true);
    expect(up.top).toBeNull();
    expect(up.bottom).toBe(680 - (560 - 4));
  });

  it("covers the page under the task title when neither side fits", () => {
    const viewport = { width: 920, height: 300 };
    const geometry = positionPicker({ top: 120, bottom: 152 }, { left: 200, width: 320 }, 48, viewport, 400);
    expect(geometry.placement).toBe("cover");
    expect(geometry.top).toBe(48 + 8);
    expect(geometry.maxHeight).toBeLessThanOrEqual(520);
  });

  it("keeps the trigger visible with keepTrigger when one side holds 240 px", () => {
    const viewport = { width: 920, height: 500 };
    const keep = positionPicker({ top: 300, bottom: 332 }, { left: 200, width: 320 }, 0, viewport, 400, { keepTrigger: true });
    expect(["below", "above"]).toContain(keep.placement);
    expect(keep.maxHeight).toBeGreaterThanOrEqual(240);
    const noKeep = positionPicker({ top: 300, bottom: 332 }, { left: 200, width: 320 }, 0, viewport, 400);
    expect(noKeep.placement).toBe("cover");
  });

  it("keeps a given placement as is", () => {
    const viewport = { width: 920, height: 680 };
    const geometry = positionPicker({ top: 100, bottom: 132 }, { left: 200, width: 320 }, 0, viewport, 400,
      { placement: "above" });
    expect(geometry.placement).toBe("above");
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

  it("shows Use a preset at the end of the OpenRouter group, both pickers, and while searching only when asked", () => {
    const main = renderModels(writingView(), "writing", null, false, true, "", field);
    const picker = main.slice(main.indexOf('id="ai-model-picker"'));
    const group = picker.slice(picker.indexOf('aria-label="OpenRouter"'));
    expect(picker).toContain("Use a preset\u2026");
    expect(group.indexOf("Use a preset\u2026")).toBeGreaterThan(0);
    expect(picker).not.toContain("Your presets");
    const fallback = renderModels(writingView(), "writing", null, true, false, "", field);
    expect(fallback.slice(fallback.indexOf('id="ai-fallback-picker"'))).toContain("Use a preset\u2026");
    const searching = renderModels(writingView(), "writing", null, false, true, "gpt", field);
    expect(searching.slice(searching.indexOf('id="ai-model-picker"'))).not.toContain("Use a preset\u2026");
    for (const query of ["preset", "@preset/demo"]) {
      const asked = renderModels(writingView(), "writing", null, false, true, query, field);
      const list = asked.slice(asked.indexOf('id="ai-model-picker"'));
      expect(list).toContain("Use a preset\u2026");
      expect(list).not.toContain("No models match");
    }
  });

  it("hides Use a preset until OpenRouter is connected", () => {
    const disconnected = writingView();
    disconnected.providers.find((provider) => provider.id === "openrouter")!.keyAdded = false;
    expect(renderModels(disconnected, "writing", null, false, true, "", field)).not.toContain("Use a preset");
    expect(renderModels(disconnected, "writing", null, true, false, "", field)).not.toContain("Use a preset");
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

  it("replaces the whole list with the labeled field, placeholder and link button", () => {
    const html = renderModelPicker(sampleModels(), "", "", "pick-model", "probe", false,
      { open: true, value: "", error: null });
    expect(html).toContain('id="preset-input"');
    expect(html).toContain("OpenRouter preset");
    expect(html).toContain('placeholder="@preset/name"');
    expect(html).toContain("Use preset");
    expect(html).toContain("Back");
    expect(html).toContain("Find your presets \u2197");
    expect(html).toContain('data-action="open-preset-page"');
    expect(html).not.toContain("model-list");
    expect(html).not.toContain("model-search");
  });

  it("opens the link as a button with no href and reports errors with role alert", () => {
    const html = renderModelPicker([], "", "", "pick-model", "probe", false,
      { open: true, value: "@preset/demo", error: null });
    expect(html).toContain('value="@preset/demo"');
    expect(html).toContain(`data-page="${PRESET_HELP_PAGE}"`);
    expect(PRESET_HELP_LINK).toBe("https://openrouter.ai/settings/presets");
    expect(html).not.toMatch(/href=/);
    const invalid = renderModelPicker([], "", "", "pick-model", "probe", false,
      { open: true, value: "nope", error: "Use the format @preset/name." });
    expect(invalid).toContain('value="nope"');
    expect(invalid).toContain("Use the format @preset/name.");
    expect(invalid).toContain('role="alert"');
    expect(invalid).toContain('aria-invalid="true"');
    const preset = { provider: "openrouter", model: "@preset/demo" };
    expect(planProbe({ primary: { provider: "groq", model: "m" }, backup: null },
      { primary: preset, backup: null }, () => true)).toEqual(preset);
  });
});

describe("model picker rendering", () => {
  it("reads Browse all N inside the same element with the full count", () => {
    const html = renderModels(writingView(), "writing");
    expect(html).toContain('data-action="toggle-models"');
    const at = html.indexOf('data-action="toggle-models"');
    const browse = html.slice(at, html.indexOf("</button>", at));
    expect(browse).toMatch(/Browse all 4$/);
  });

  it("shows a chosen model outside the short list as a selected row", () => {
    const picked = writingView();
    picked.tasks.writing.selected = { provider: "groq", model: "llama-3.3-70b" };
    const html = renderModels(picked, "writing");
    expect(html).toContain("Llama 3.3 70B");
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  });

  it("shows Fallback with its explanation and No fallback by default", () => {
    const html = renderModels(writingView(), "writing");
    expect(html).toContain('<section class="fallback-section"');
    expect(html).toContain("Used when the main model hits a limit or stops answering.");
    expect(html).not.toContain("<p class=\"sub\">");
    expect(html).toContain("No fallback");
  });

  it("disables the Fallback section while one model is available", () => {
    const single = writingView();
    // One provider is still unconnected, so the empty fallback offers to add it.
    single.providers.find((provider) => provider.id === "openrouter")!.keyAdded = false;
    (single.tasks.writing as unknown as { allModels: PickerModel[] }).allModels =
      (single.tasks.writing as unknown as { allModels: PickerModel[] }).allModels.slice(0, 1);
    const html = renderModels(single, "writing");
    expect(html).toContain("is-disabled");
    expect(html).toContain("Needs a second model.");
    expect(html).toContain('data-action="add-provider"');
  });

  it("renders grouped provider headers under short-list rows, no provider names in rows", () => {
    const html = renderModels(writingView(), "writing", null, false, true, "");
    expect(html).toContain('type="search"');
    expect(html).toContain("Recommended");
    expect(html).not.toContain("Not checked");
    expect(html).not.toContain("Same model");
    expect(html).not.toContain("OpenRouter \u00b7");
    const browse = html.slice(html.indexOf('id="ai-model-card"'), html.indexOf('id="ai-model-picker"'));
    expect(browse).toContain('class="mb one"');
    expect(browse).toContain('<b title="Groq">Groq</b>');
  });

  it("filters by search and wraps the first match in mark", () => {
    const searched = renderModels(writingView(), "writing", null, false, true, "llama");
    const picker = searched.slice(searched.indexOf('id="ai-model-picker"'));
    expect(picker).toContain("Llama 3.3 70B");
    expect(picker).toContain("<mark>");
    expect(picker).not.toContain("GPT-OSS 120B");
    const empty = renderModelPicker([], "", "zzz", "pick-model", "probe");
    expect(empty).toContain("No models match \u201czzz\u201d");
    expect(empty).toContain('data-action="clear-search"');
  });

  it("shows the model id only when names collide or the search matched the id", () => {
    const same: PickerModel[] = [
      { ...catalog, model: "a-1", name: "Same" },
      { ...catalog, model: "a-2", name: "Same" },
      { ...catalog, model: "other", name: "Other" },
    ];
    const html = renderModelPicker(same, "", "", "pick-model", "probe");
    expect(html.match(/class="mid mono"/g)).toHaveLength(2);
    const searched = renderModelPicker(
      [{ ...catalog, model: "hidden-id-xyz", name: "Visible" }], "", "hidden-id", "pick-model", "probe");
    expect(searched).toContain("hidden-id-xyz");
    expect(searched).toContain("<mark>");
  });

  it("shows Preview inside the name and Live only for dictation in Live mode", () => {
    const preview: PickerModel[] = [
      { ...catalog, model: "p-1", name: "P One", preview: true },
    ];
    expect(renderModelPicker(preview, "", "", "pick-model", "probe")).toContain('<span class="preview">Preview</span>');
    const live: PickerModel[] = [
      { ...catalog, model: "l-1", name: "Stream One", mode: "Live" },
    ];
    expect(renderModelPicker(live, "", "", "pick-model", "probe", false, null, [], true)).toContain(">Live<");
    expect(renderModelPicker(live, "", "", "pick-model", "probe", false, null, [], false)).not.toContain(">Live<");
  });

  it("keeps provider loading and failed rows with retry", () => {
    const loading = renderModels(writingView(), "writing", null, false, true, "", null, [
      { provider: "openrouter", providerName: "OpenRouter", state: "loading" },
      { provider: "groq", providerName: "Groq", state: "loading" },
    ]);
    expect(loading).toContain("GPT-OSS 120B");
    expect(loading).toContain("Recommended");
    expect(loading).toContain('role="status" data-provider="openrouter">');
    expect(loading).toContain("Loading more OpenRouter models\u2026");
    expect(loading).toContain("Loading more Groq models\u2026");

    const failed = renderModels(writingView(), "writing", null, false, true, "", null, [
      { provider: "openrouter", providerName: "OpenRouter", state: "failed" },
    ]);
    expect(failed).toContain("Could not load more OpenRouter models.");
    expect(failed).toContain('data-action="retry-provider"');
    expect(failed).toContain("Try again");
  });

  it("marks the selected option with a radio and aria-selected", () => {
    const html = renderModels(writingView(), "writing", null, false, true, "");
    const picker = html.slice(html.indexOf('id="ai-model-picker"'));
    expect(picker).toContain('aria-selected="true"');
    expect(picker).toContain('<span class="radio" aria-hidden="true"></span>');
    expect(picker).not.toContain('class="tick"');
    const fallback = renderModels(writingView(), "writing", null, true, false, "");
    expect(fallback.slice(fallback.indexOf('id="ai-fallback-picker"')))
      .toContain("No fallback");
  });

  // The HTML of one model's row, and of the Fallback field.
  const rowOf = (html: string, key: string) => {
    const at = html.indexOf(`data-choice="${key}"`);
    return at < 0 ? "" : html.slice(html.lastIndexOf('<div class="m mrow', at), html.indexOf("</span></div>", at));
  };
  const fallbackOf = (html: string) => html.slice(html.indexOf('id="ai-fallback-field"'));
  const MAIN = "groq|openai/gpt-oss-120b";
  const silent = (key = MAIN, reason = "This key cannot access the model") => new Map([[`writing|${key}`, { ok: false, reason }]]);
  const draw = (view: ReturnType<typeof writingView>, status: ModelStatus | null, results = new Map<string, { ok: boolean; reason: string }>()) =>
    renderModels(view, "writing", status, false, false, "", null, [], results);

  it("says a model did not answer in the row of that model, and nowhere else", () => {
    const html = draw(writingView(), null, silent());
    const row = rowOf(html, MAIN);
    expect(row).toContain('data-severity="error"');
    expect(row).toContain('<span class="st-text">Did not answer</span>');
    expect(row).toContain(`data-action="retry-model" data-choice="${MAIN}" data-place="main">Try again</button>`);
    expect(row).toContain('aria-label="This key cannot access the model. Try again or pick another model."');
    // The row says one thing at a time, and nothing hangs under the list.
    expect(row).not.toContain("Recommended");
    expect(html.match(/Did not answer/g)).toHaveLength(1);
    expect(html).not.toContain("ai-note");
    expect(readFileSync("desktop/src/styles.css", "utf8")).not.toContain("ai-note");
  });

  it("always shows the row of the chosen model, also when only the full list has it", () => {
    const view = writingView();
    view.tasks.writing.selected = { provider: "openrouter", model: "vendor/hidden-model" };
    const key = "openrouter|vendor/hidden-model";
    expect(rowOf(draw(view, null, silent(key)), key)).toContain("Did not answer");
    // Not even an empty list hides it.
    view.tasks.writing.models = [];
    (view.tasks.writing as unknown as { allModels: PickerModel[] }).allModels = [];
    expect(rowOf(draw(view, null, silent(key)), key)).toContain("Did not answer");
  });

  it("shows Testing and Works in the same row, and a newer passed test clears the saved failure", () => {
    expect(rowOf(draw(writingView(), { kind: "testing", key: MAIN, place: "main" }, silent()), MAIN)).toContain("Testing\u2026");
    expect(rowOf(draw(writingView(), { kind: "ok", key: MAIN, place: "main" }), MAIN)).toContain('<span class="st-text">Works</span>');
    const view = writingView();
    const chosen = view.tasks.writing.models.find((model) => `${model.provider}|${model.model}` === MAIN) as PickerModel;
    chosen.checkResult = { ok: false, message: "This key cannot access the model" };
    (view.tasks.writing as unknown as { allModels: PickerModel[] }).allModels = view.tasks.writing.models as PickerModel[];
    expect(taskFailures(view, "writing").main).toBe("This key cannot access the model");
    expect(taskFailures(view, "writing", new Map([[`writing|${MAIN}`, { ok: true, reason: "" }]])).main).toBeNull();
  });

  it("puts a fallback's failure in the Fallback field, not in the list", () => {
    const view = writingView();
    view.tasks.writing.backup = { provider: "openrouter", model: "vendor/spare" };
    const html = draw(view, null, silent("openrouter|vendor/spare"));
    expect(fallbackOf(html)).toContain("Did not answer");
    expect(html.slice(0, html.indexOf('id="ai-fallback-field"'))).not.toContain("Did not answer");
  });

  it("says a choice was not saved in the row of the model that was tried", () => {
    const tried = "openrouter|vendor/tried";
    const html = draw(writingView(), { kind: "unsaved", key: tried, place: "main", reason: "Offline" });
    expect(rowOf(html, tried)).toContain("Not saved");
    expect(rowOf(html, tried)).toContain('data-severity="warn"');
    expect(rowOf(html, tried)).toContain('aria-checked="false"');
    expect(rowOf(html, MAIN)).not.toContain("Not saved");
  });

  it("marks the tab and the section of a task whose model did not answer", () => {
    const view = writingView();
    expect(modelsHaveProblem(view)).toBe(false);
    const results = silent();
    expect(modelsHaveProblem(view, results)).toBe(true);
    const html = renderModels(view, "practice", null, false, false, "", null, [], results);
    const tab = (task: string) => new RegExp(`data-task="${task}">([\\s\\S]*?)</button>`).exec(html)?.[1] ?? "";
    expect(tab("writing")).toContain("st-dot is-error");
    expect(tab("practice")).not.toContain("st-dot");
  });

  it("shows one question mark per tabs plus Fallback and the empty Add provider state", () => {
    const html = renderModels(writingView(), "writing");
    expect(html).toContain("models-head");
    expect(html).toContain("Dictation");
    expect(html).toContain("Writing");
    expect(html).toContain("Practice");
    // With every provider connected there is nothing to add; unconnect one
    // and the title line offers it again.
    expect(html).not.toContain('data-action="add-provider"');
    const addable = writingView();
    addable.providers.find((provider) => provider.id === "openrouter")!.keyAdded = false;
    expect(renderModels(addable, "writing")).toContain('data-action="add-provider" aria-haspopup="dialog">Add provider</button>');
    expect(html).not.toContain("<p class=\"sub\">");
    const empty = writingView();
    empty.providers.forEach((provider) => { provider.keyAdded = false; });
    empty.tasks.writing.models = [];
    (empty.tasks.writing as unknown as { allModels: PickerModel[] }).allModels = [];
    empty.tasks.writing.selected = null;
    const emptyHtml = renderModels(empty, "writing");
    expect(emptyHtml).toContain("No models yet");
    expect(emptyHtml).toContain("Add provider");
  });

  it("keeps every ? text to 25 words or fewer", () => {
    const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
    for (const task of ["dictation", "writing", "practice"] as const) {
      const html = renderModels(writingView(), task);
      const tips = [...html.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1]!);
      expect(tips.length).toBeGreaterThan(0);
      for (const text of tips) expect(words(text)).toBeLessThanOrEqual(25);
    }
    for (const reason of [
      "The provider did not answer the check right now",
      "Did not answer in the format gloss needs",
      "This key cannot access the model",
      "The test could not run right now",
    ]) {
      const line = statusLineFor({ kind: "model_silent", reason })!;
      expect(line.reason.startsWith(`${reason}.`)).toBe(true);
      expect(words(line.reason)).toBeLessThanOrEqual(25);
    }
  });
});

describe("usage month", () => {
  it("reads 2026-12 as December 2026", () => {
    expect(usageMonth("2026-12")).toBe("December 2026");
    expect(usageMonth("later")).toBe("This month");
  });

  it("renders the empty month and a used one", () => {
    const empty = renderUsage({ month: "2026-12", rows: [] });
    expect(empty).toContain("No usage this month yet");
    expect(empty).not.toContain("Copy details");
    const html = renderUsage({ month: "2026-12", rows: [
      { provider: "groq", providerName: "Groq", costMicros: 380_000, requests: 1240, priceUnknown: false, unpricedRequests: 0 },
    ] });
    expect(html).toContain("December 2026");
    expect(html).toContain("$0.38");
    expect(html).toContain("Copy details");
  });
});

describe("a language the maker does not list", () => {
  const note = { label: "Russian not listed", about: "Meta doesn\u2019t list Russian for this model. It may still work." };
  const voice: PickerModel = { provider: "meta", providerName: "Meta", recommended: false, phrase: "", tooltip: "", preview: false,
    model: "muse-voice", name: "Muse Voice", mode: "Live", recommendedPlace: 1, languageNote: note };
  const other: PickerModel = { ...voice, model: "other", name: "Other", recommendedPlace: 2, languageNote: undefined };
  const said = `<span class="languages" title="${note.about}">${note.label}</span>`;
  const count = (html: string) => html.split(said).length - 1;

  it("is said in the row, the full list, a search and the fallback, and the row can still be chosen", () => {
    const view = writingView();
    view.tasks.dictation = { models: [voice, other], allModels: [voice, other], fallbackModels: [{ ...voice, sameModel: false }],
      selected: { provider: "meta", model: "other" }, backup: { provider: "meta", model: "muse-voice" } };
    // Once in its row and once in the closed Fallback field.
    const page = renderModels(view, "dictation");
    expect(count(page)).toBe(2);
    expect(page).toContain('data-action="choose" data-choice="meta|muse-voice"');
    expect(count(renderModelPicker([voice, other], "", "", "pick-model", "p", false, null, [], true))).toBe(1);
    expect(count(renderModelPicker([voice, other], "", "muse", "pick-model", "p", false, null, [], true))).toBe(1);
    expect(count(renderModelPicker([other], "", "", "pick-model", "p", false, null, [], true))).toBe(0);
  });
});

describe("a server the person named", () => {
  it("shows the newest versions first", () => {
    const view = writingView();
    view.providers = [{ ...view.providers[0]!, id: "custom", name: "Inception", recommended: false }];
    const own = ["mercury-2", "mercury-2.5", "mercury-3", "mercury-edit-2"].map((model) => ({
      ...catalog, provider: "custom", providerName: "Inception", model, name: model, checked: false,
    }));
    view.tasks.writing = { ...view.tasks.writing, models: own, allModels: own, selected: { provider: "custom", model: "mercury-3" } };
    const page = renderModels(view, "writing");
    const shown = [...page.matchAll(/mercury-[\w.-]+/g)].map((match) => match[0]).filter((name, i, all) => all.indexOf(name) === i);
    expect(shown).toEqual(["mercury-3", "mercury-2.5"]);
  });
});
