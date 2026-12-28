import { describe, expect, it } from "vitest";
import {
  getModelDescriptor,
  getModelScreenInfo,
  getProviderDescriptor,
  isRetiredFor,
  MODEL_CATALOG,
  PROVIDER_CATALOG,
  reasoningEffortFor,
  type ModelDescriptor,
  type ProviderDescriptor,
  type ReasoningEffort,
} from "@/server/models/catalog";

// baseUrl and keyTestUrl are optional, so they are checked separately from required fields.
const PROVIDER_FIELDS = [
  "badge",
  "enabled",
  "group",
  "id",
  "name",
  "protocol",
  "recommended",
  "screen",
  "sourceUrl",
  "usageFormat",
  "verified",
  "verifiedAt",
];
const MODEL_FIELDS = [
  "badge",
  "features",
  "model",
  "provider",
  "recommended",
  "sourceUrl",
  "tasks",
  "tooltip",
  "verified",
  "verifiedAt",
];

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

// A sentence ends at ., ! or ? followed by a space or the end of the text,
// so a version number such as 1.0 does not count as a sentence break.
function sentenceCount(text: string): number {
  return (text.match(/[.!?](?=\s|$)/g) ?? []).length;
}

function providerById(id: string): ProviderDescriptor {
  const found = PROVIDER_CATALOG.find((provider) => provider.id === id);
  if (!found) throw new Error(`missing provider ${id}`);
  return found;
}

function modelFor(provider: string, model: string): ModelDescriptor {
  const found = MODEL_CATALOG.find((item) => item.provider === provider && item.model === model);
  if (!found) throw new Error(`missing ${provider}:${model}`);
  return found;
}

describe("provider descriptors", () => {
  it("describes each provider with exactly the fields the catalog defines", () => {
    for (const provider of PROVIDER_CATALOG) {
      const fields = Object.keys(provider).filter((key) => key !== "baseUrl" && key !== "keyTestUrl" && key !== "chat");
      expect(fields.sort()).toEqual(PROVIDER_FIELDS);
    }
  });

  it("knows how to send text to every provider with a text model, and says where that was read", () => {
    for (const provider of PROVIDER_CATALOG) {
      const servesText = MODEL_CATALOG.some((model) => model.provider === provider.id && !model.tasks.includes("Dictation"));
      expect(Boolean(provider.chat), provider.id).toBe(servesText);
      if (!provider.chat) continue;
      expect(provider.chat.sourceUrl).toMatch(/^https:\/\//);
      expect(provider.chat.checkedAt).toMatch(/^2026-\d\d-\d\d$/);
    }
  });

  it("uses Mistral's documented models endpoint for key checks", () => {
    expect(providerById("mistral")).toMatchObject({
      baseUrl: "https://api.mistral.ai/openai/v1",
      keyTestUrl: "https://api.mistral.ai/v1/models",
    });
  });

  it("uses OpenRouter's free current-key endpoint for key checks", () => {
    expect(providerById("openrouter")).toMatchObject({
      baseUrl: "https://openrouter.ai/api/v1",
      keyTestUrl: "https://openrouter.ai/api/v1/key",
    });
  });

  it("groups providers that serve speech and text once under Text", () => {
    expect(providerById("meta").group).toBe("Text");
    expect(providerById("groq").group).toBe("Text");
    expect(providerById("openrouter").group).toBe("Text");
  });

  it("dates and sources every verified provider", () => {
    for (const provider of PROVIDER_CATALOG.filter((item) => item.verified)) {
      expect(provider.verifiedAt).toMatch(/^2026-11-\d{2}$/);
      expect(provider.sourceUrl).toMatch(/^https:\/\//);
    }
  });

  it("keeps each provider badge within four words and free of free, paid or card wording", () => {
    for (const provider of PROVIDER_CATALOG) {
      expect(wordCount(provider.badge)).toBeLessThanOrEqual(4);
      expect(provider.badge).not.toMatch(/\b(free|paid|card)\b/i);
    }
  });

  it("enables Groq, OpenRouter and Meta with their verified addresses", () => {
    expect(providerById("groq")).toMatchObject({
      verified: true,
      enabled: true,
      baseUrl: "https://api.groq.com/openai/v1",
    });
    expect(providerById("openrouter")).toMatchObject({
      verified: true,
      enabled: true,
      baseUrl: "https://openrouter.ai/api/v1",
    });
    expect(providerById("meta")).toMatchObject({
      verified: true,
      enabled: true,
      baseUrl: "https://api.meta.ai/v1",
    });
  });

  it("records Russia and Belarus as prohibited for Meta, as the sheet states", () => {
    expect(providerById("meta").badge).toBe("Russia and Belarus prohibited");
  });
});

describe("reasoning effort", () => {
  it("sets its own effort only for the models that think at length by default", () => {
    const pairs = MODEL_CATALOG.flatMap((model) => typeof model.effort === "object"
      ? [`${model.provider}:${model.model} ${model.effort.light}/${model.effort.full}`] : []);
    expect(pairs).toEqual([
      "openrouter:meta/muse-ember-1.1 minimal/low", "openrouter:meta/muse-spark-1.3 minimal/low",
      "meta:muse-spark-1.3 minimal/low", "meta:muse-ember-1.1 minimal/low", "meta:muse-ember-1.0 minimal/low",
      "gemini-compatible:gemini-3.8-flash low/low", "gemini-compatible:gemini-4-hydrogen low/low",
      "openai:gpt-6-luna low/low", "deepseek:deepseek-flash low/low",
    ]);
  });

  it("sends no effort to a model whose provider lists none", () => {
    expect(MODEL_CATALOG.filter((model) => model.effort === "never").map((model) => model.model))
      .toEqual(["gpt-4.1-mini", "mistral-small-latest"]);
    expect(reasoningEffortFor("mistral", "mistral-small-latest", 4096, "low")).toBeUndefined();
  });

  it("asks those models for little reasoning, and for the least when there is little room", () => {
    const effort = (maxTokens: number, requested?: ReasoningEffort) =>
      reasoningEffortFor("openrouter", "meta/muse-ember-1.1", maxTokens, requested);
    expect(effort(4096)).toBe("low");
    expect(effort(4096, "max")).toBe("low");
    expect(effort(4096, "low")).toBe("minimal");
    expect(effort(2048)).toBe("minimal");
    expect(effort(2048, "medium")).toBe("minimal");
  });

  it("leaves every other listed model with what the role asks", () => {
    expect(reasoningEffortFor("openrouter", "openai/gpt-oss-120b", 2048)).toBeUndefined();
    expect(reasoningEffortFor("openrouter", "openai/gpt-oss-120b", 4096, "medium")).toBe("medium");
    // A model gloss does not know may think at length, so it is asked for little.
    expect(reasoningEffortFor("openrouter", "someone/unlisted", 2048)).toBe("low");
    expect(reasoningEffortFor("openrouter", "someone/unlisted", 4096, "medium")).toBe("low");
    // The person's own server is asked to think little, whatever the role says.
    expect(reasoningEffortFor("custom", "muse-ember-1.1", 2048)).toBe("low");
    // The same name on another provider is another model.
    expect(reasoningEffortFor("local", "muse-ember-1.1", 2048)).toBeUndefined();
  });
});

describe("Gemini-compatible descriptor", () => {
  it("uses the verified OpenAI-compatible endpoint while leaving usage unknown", () => {
    const gemini = providerById("gemini-compatible");
    expect(gemini.verified).toBe(true);
    expect(gemini.enabled).toBe(true);
    expect(gemini.recommended).toBe(false);
    expect(gemini.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(gemini.badge).toBe("");
    expect(gemini.sourceUrl).toBe("https://ai.google.dev/gemini-api/docs/openai");
    expect(gemini.verifiedAt).toBe("2026-11-18");
    expect(gemini.protocol).toBe("openai-compatible");
    expect(gemini.usageFormat).toBe("unknown");
  });

  it("offers verified Gemini models for both text tasks and leaves quality recommendations empty", () => {
    expect(MODEL_CATALOG.filter((model) => model.provider === "gemini-compatible").map((model) => model.model))
      .toEqual(["gemini-3.8-flash", "gemini-4-hydrogen"]);
    for (const model of MODEL_CATALOG.filter((item) => item.provider === "gemini-compatible")) {
      expect(model.tasks).toEqual(["Writing", "Practice"]);
      expect(model.recommended).toBe(false);
      expect(model.badge).toBe("");
    }
  });
});

describe("catalog lookups", () => {
  it("finds a provider by id and reports an unknown one as absent", () => {
    expect(getProviderDescriptor("groq")?.name).toBe("Groq");
    expect(getProviderDescriptor("gemini-compatible")?.enabled).toBe(true);
  });

  it("finds a model by provider and model id, and reports an unknown pair as absent", () => {
    expect(getModelDescriptor("groq", "openai/gpt-oss-120b")?.tasks).toEqual(["Writing", "Practice"]);
    expect(getModelDescriptor("openrouter", "meta/muse-spark-1.3")?.tasks).toEqual(["Writing", "Practice"]);
    expect(getModelDescriptor("meta", "muse-voice-transcribe-1.0")?.tasks).toEqual(["Dictation"]);
    expect(getModelDescriptor("groq", "muse-spark-1.3")).toBeUndefined();
  });
});

describe("model entries", () => {
  it("describes each model with exactly the fields the catalog defines", () => {
    for (const model of MODEL_CATALOG) {
      // The optional fields are checked on their own.
      expect(Object.keys(model).filter((field) => !["retiredFor", "effort", "noTemperature"].includes(field)).sort()).toEqual(MODEL_FIELDS);
    }
  });

  it("points every model at a known provider and does not repeat a provider and model pair", () => {
    const providerIds = new Set(PROVIDER_CATALOG.map((provider) => provider.id));
    const pairs = new Set<string>();
    for (const model of MODEL_CATALOG) {
      expect(providerIds.has(model.provider)).toBe(true);
      pairs.add(`${model.provider}:${model.model}`);
    }
    expect(pairs.size).toBe(MODEL_CATALOG.length);
  });

  it("dates and sources every verified model, and only verified models carry tooltip text", () => {
    for (const model of MODEL_CATALOG) {
      expect(model.verified).toBe(true);
      expect(model.verifiedAt).toMatch(/^2026-1[12]-\d{2}$/);
      expect(model.sourceUrl).toMatch(/^https:\/\//);
      expect(model.tooltip).not.toBe("");
      expect(providerById(model.provider).verified).toBe(true);
    }
    for (const pair of [
      ["groq", "whisper-large-v3-turbo"],
      ["groq", "whisper-large-v3"],
      ["soniox", "stt-async-v6"],
    ]) {
      expect(modelFor(pair[0], pair[1]).verifiedAt).toBe("2026-11-20");
    }
    expect(modelFor("vercel", "microsoft/mai-transcribe-2.5").verifiedAt).toBe("2026-12-28");
  });

  it("keeps each badge within four words and each tooltip to one sentence", () => {
    for (const model of MODEL_CATALOG) {
      expect(wordCount(model.badge)).toBeLessThanOrEqual(4);
      expect(model.tooltip.endsWith(".")).toBe(true);
      expect(sentenceCount(model.tooltip)).toBe(1);
    }
  });

  it("keeps free, paid and card wording out of badges", () => {
    for (const model of MODEL_CATALOG) {
      expect(model.badge).not.toMatch(/\b(free|paid|card)\b/i);
    }
  });

  it("gives features to dictation models only, using live and after-stop", () => {
    for (const model of MODEL_CATALOG) {
      if (model.tasks.includes("Dictation")) {
        expect(model.features.length).toBeGreaterThan(0);
        expect(new Set(model.features).size).toBe(model.features.length);
        for (const feature of model.features) {
          expect(["live", "after-stop"]).toContain(feature);
        }
      } else {
        expect(model.features).toEqual([]);
      }
    }
  });

  it("keeps OpenRouter speech file-only and gives Meta's voice model live and after stop", () => {
    expect(modelFor("openrouter", "meta/muse-voice-transcribe-1.0").features).toEqual(["after-stop"]);
    expect(modelFor("meta", "muse-voice-transcribe-1.0").features).toEqual(["live", "after-stop"]);
  });

  it("recommends only the models the owner chose", () => {
    expect(MODEL_CATALOG.filter((model) => model.recommended).map((model) => `${model.provider}:${model.model}`))
      .toEqual(["soniox:stt-async-v6", "soniox:stt-rt-v6", "openrouter:meta/muse-ember-1.1", "meta:muse-ember-1.1"]);
  });

  it("offers Meta Muse Ember 1.1 for text tasks and carries no contributor-mode model id", () => {
    const ember = modelFor("meta", "muse-ember-1.1");
    expect(ember.tasks).toEqual(["Writing", "Practice"]);
    expect(ember.recommended).toBe(true);
    expect(ember.sourceUrl).toBe("https://dev.meta.ai/docs/pricing-rate-limits");
    expect(ember.tooltip).toContain("150 requests");
    expect(getModelScreenInfo("meta", "muse-ember-1.1").name).toBe("Muse Ember 1.1");
    // Contributor-mode Spark variants are removed on Dec 16, 2026; nothing in
    // the catalog may reference them (standard Spark ids stay).
    for (const model of MODEL_CATALOG) {
      expect(model.model).not.toContain("-contributor");
    }
    expect(getModelDescriptor("meta", "muse-spark-1.3-contributor")).toBeUndefined();
  });

  it("offers Muse Ember 1.1 through OpenRouter with its own source and check date", () => {
    expect(modelFor("openrouter", "meta/muse-ember-1.1")).toMatchObject({
      tasks: ["Writing", "Practice"],
      sourceUrl: "https://openrouter.ai/api/v1/models/meta/muse-ember-1.1/endpoints",
      verifiedAt: "2026-12-24",
      verified: true,
    });
    expect(modelFor("openrouter", "meta/muse-ember-1.1").retiredFor).toBeUndefined();
    expect(getModelScreenInfo("openrouter", "meta/muse-ember-1.1").name).toBe("Muse Ember 1.1");
  });

  it("retires Muse Spark 1.3 on OpenRouter for Writing and the OpenAI model that is being shut down", () => {
    expect(MODEL_CATALOG.filter((model) => model.retiredFor)
      .map((model) => [model.provider, model.model, model.retiredFor])).toEqual([
      ["openrouter", "meta/muse-spark-1.3", ["Writing"]],
      ["openai", "gpt-4.1-mini", ["Writing", "Practice"]],
    ]);
    expect(modelFor("openrouter", "meta/muse-spark-1.3").tasks).toEqual(["Writing", "Practice"]);
    expect(isRetiredFor("openrouter", "meta/muse-spark-1.3", "Writing")).toBe(true);
    expect(isRetiredFor("openrouter", "meta/muse-spark-1.3", "Practice")).toBe(false);
    expect(isRetiredFor("meta", "muse-spark-1.3", "Writing")).toBe(false);
  });

  it("offers every verified GPT-OSS model for both Writing and Practice", () => {
    const ossModels = MODEL_CATALOG.filter((model) => model.model.startsWith("openai/gpt-oss-"));
    expect(ossModels).toHaveLength(4);
    for (const model of ossModels) expect(model.tasks).toEqual(["Writing", "Practice"]);
  });
});
