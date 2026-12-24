// Wave 120 task N: human model names, explainable missing fallback,
// Usage period/denominator labels, and the build channel badge.
import { describe, expect, it } from "vitest";
import type { AiSettingsView } from "@/shared/ai-settings";
import { createByokSession } from "@/server/auth/byok";
import { recordModelUsage } from "@/server/usage/counter";
import { buildUsageView } from "@/server/models/screen";
import { prettyName } from "@/server/models/provider-model-list";
import { readFileSync } from "node:fs";
import { renderModels, renderUsage } from "../desktop/src/ai-view";
import { humanModelName, modelTitle } from "../desktop/src/model-picker";
import { versionDetails, versionLine } from "../desktop/src/general-view";
import { createTempDb } from "./server/helpers/db";

const groq = { provider: "groq", providerName: "Groq", recommended: false, phrase: "", tooltip: "", preview: false, mode: null as null };

function singleModelView(): AiSettingsView {
  return {
    providers: [{ id: "groq", name: "Groq", group: "Text", recommended: true, serves: "Text", phrase: "", tooltip: "", keyAdded: true, more: false, keyPage: "" }],
    tasks: {
      dictation: { models: [], fallbackModels: [], selected: null, backup: null },
      writing: {
        models: [{ ...groq, model: "llama-3.3-70b-versatile", name: "llama-3.3-70b-versatile" }],
        fallbackModels: [],
        selected: { provider: "groq", model: "llama-3.3-70b-versatile" },
        backup: null,
      },
      practice: { models: [], fallbackModels: [], selected: null, backup: null },
    },
  } as unknown as AiSettingsView;
}

describe("wave120 N: model names and fallback", () => {
  it("humanizes a raw model id for display", () => {
    expect(humanModelName("llama-3.3-70b-versatile")).toBe("Llama 3.3 70b Versatile");
    expect(humanModelName("openai/gpt-oss-120b")).toBe("Gpt Oss 120b");
    expect(humanModelName("models/gemini-2.5-flash")).toBe("Gemini 2.5 Flash");
  });

  it("does not repeat the raw id in a title when the name is the id", () => {
    const title = modelTitle({ ...groq, model: "llama-3.3-70b", name: "llama-3.3-70b" });
    expect(title).toBe("Groq · llama-3.3-70b");
  });

  it("explains a missing fallback when only the main model exists", () => {
    const html = renderModels(singleModelView(), "writing");
    expect(html).toContain("No other model with your connected providers can do");
    expect(html).toContain("serve the same task and be a different model");
  });

  it("shows a humanized name for a saved model outside the lists", () => {
    const view = singleModelView();
    view.tasks.writing.models = [];
    view.tasks.writing.allModels = [
      { ...groq, model: "llama-3.3-70b-versatile", name: "Llama 3.3 70B Versatile" },
    ];
    const html = renderModels(view, "writing");
    expect(html).toContain("Llama 3.3 70B Versatile");
    expect(html).not.toContain(">llama-3.3-70b-versatile<");
  });
});

describe("wave120 N: build channel", () => {
  it("reads alpha/preview from the version suffix only", () => {
    expect(versionLine({ version: "0.1.0-alpha.3", build: "12" })).toBe("gloss 0.1.0 Alpha (build 12)");
    expect(versionLine({ version: "0.1.0-alpha.3", build: null })).toBe("gloss 0.1.0 Alpha");
    expect(versionLine({ version: "2.1.0-preview" })).toBe("gloss 2.1.0 Preview");
    expect(versionLine({ version: "1.0.0-beta.1" })).toBe("gloss 1.0.0 Beta");
    expect(versionLine({ version: "1.0.0-rc.1" })).toBe("gloss 1.0.0 RC");
    expect(versionLine({ version: "1.0.0", build: "40" })).toBe("gloss 1.0.0 (build 40)");
    expect(versionDetails({ version: "0.1.0-alpha.3", build: "12", engineVersion: "0.2.0", os: "macos" }))
      .toBe("gloss 0.1.0-alpha.3 (build 12), engine 0.2.0, macOS");
    expect(versionDetails({ version: "0.1.0-alpha.3", os: "macos" })).toBe("gloss 0.1.0-alpha.3, macOS");
  });
});

describe("wave120 N: usage labels and same-filter totals", () => {
  it("labels both blocks with the same month and the attempt denominator", () => {
    const html = renderUsage({
      month: "2026-11",
      rows: [{ provider: "groq", providerName: "Groq", costMicros: 0, requests: 3026, priceUnknown: false, unpricedRequests: 0 }],
      operations: [{
        role: "proofread", roleName: "Check text", provider: "groq", providerName: "Groq",
        requests: 3026, answers: 257, measuredResponses: 257, fallbackSwitches: 0,
        inputTokens: 1000, cacheReadTokens: 0, outputTokens: 500, reasoningTokens: 0, averageTokens: 1500 / 257,
      }],
    });
    expect(html).toContain("November 2026");
    expect(html).toContain("Tokens — November 2026");
    expect(html).toContain("257 answers with token counts");
    expect(html).toContain("3,026 requests");
    // A switched call was served by both providers: it is two provider
    // requests, recorded under each serving provider — the operation total
    // does not exceed the Requests column because of fallback.
    expect(html).toContain("add up to the Requests column");
    expect(html).not.toContain("can add up to more than the Requests column");
    expect(html).toContain("counts once per provider that served it");
  });

  it("server-side synthesized rows get human names, not raw ids", () => {
    expect(prettyName("llama-3.3-70b-versatile")).toBe("Llama 3.3 70b Versatile");
    expect(prettyName("openai/gpt-oss-120b")).toBe("Gpt Oss 120b");
    const screen = readFileSync("src/server/models/screen.ts", "utf8");
    expect(screen).toContain("name: prettyName(choice.model)");
    expect(screen).not.toContain("name: choice.model");
  });

  it("block list offers a real choice of running apps, keeping entries and the quick action", () => {
    const source = readFileSync("desktop/src/disabled-programs.ts", "utf8");
    expect(source).toContain('document.createElement("select")');
    expect(source).toContain("Turn off in selected app");
    expect(source).toContain("Turn off in ${current}");
    expect(source).toContain("availablePrograms");
    const overview = readFileSync("desktop/src-tauri/src/state.rs", "utf8");
    expect(overview).toContain("available_programs: self.platform.running_app_names()");
  });

  it("daily provider totals and monthly operation totals agree under the same month filter", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const inMonth = new Date("2026-11-18T12:00:00.000Z");
      const prevMonth = new Date("2026-10-31T12:00:00.000Z");
      for (let i = 0; i < 3; i++) {
        recordModelUsage({ learnerId: learner.id, provider: "groq", task: "writing", model: "llama-3.3-70b-versatile", role: "proofread", usage: null, answered: i < 2, measured: false, now: inMonth, db: temp.db });
      }
      recordModelUsage({ learnerId: learner.id, provider: "groq", task: "writing", model: "llama-3.3-70b-versatile", role: "proofread", usage: null, answered: true, measured: false, now: prevMonth, db: temp.db });

      const view = buildUsageView(learner.id, inMonth, temp.db);
      const providerRequests = view.rows.reduce((sum, row) => sum + row.requests, 0);
      const operationRequests = (view.operations ?? []).reduce((sum, row) => sum + row.requests, 0);
      expect(view.month).toBe("2026-11");
      expect(providerRequests).toBe(3);
      expect(operationRequests).toBe(3);
    } finally {
      temp.cleanup();
    }
  });
});
