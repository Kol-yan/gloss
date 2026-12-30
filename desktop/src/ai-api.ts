import type { AiKeyResult, AiModelView, AiSettingsView, AiTask, AiTestKeyRequest, AiUsageView } from "../../src/shared/ai-settings";
import type {
  BuiltinModelAction, BuiltinModelsView, DictationEditingRequest, DictationEditingResponse, DictionaryRequest, DictionaryResponse, ModelStorage,
} from "../../src/shared/contracts";
import { invoke } from "./bridge";
// The page has no network access of its own; the app forwards these calls to
// the settings routes of the server and hands back the JSON text.
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const text = await invoke<string>("ai_settings_request", {
    method,
    path,
    body: body === undefined ? null : JSON.stringify(body),
  });
  return JSON.parse(text) as T;
}

export interface AiProviderModelsView {
  status: "loaded" | "failed";
  models: AiModelView[];
  nextOffset?: number | null;
}

export const aiApi = {
  load: () => call<AiSettingsView>("GET", "/api/ai-settings"),
  loadProviderModels: async (provider: string, task: AiTask): Promise<AiProviderModelsView> => {
    const models: AiModelView[] = [];
    let offset = 0;
    let failed = false;
    for (let pageCount = 0; pageCount < 10_000; pageCount += 1) {
      const page = await call<AiProviderModelsView>("GET",
        `/api/ai-settings/models/${encodeURIComponent(provider)}/${task}/${offset}`);
      models.push(...page.models);
      failed ||= page.status === "failed";
      if (page.nextOffset == null) return { status: failed ? "failed" : "loaded", models };
      if (page.nextOffset !== offset + page.models.length || page.nextOffset <= offset) {
        return { status: "failed", models };
      }
      offset = page.nextOffset;
    }
    return { status: "failed", models };
  },
  usage: () => call<AiUsageView>("GET", "/api/ai-settings/usage"),
  choose: (task: AiTask, primary: { provider: string; model: string }, backup: { provider: string; model: string } | null) =>
    call<AiSettingsView>("PUT", "/api/ai-settings/choice", { task, primary, backup }),
  addKey: (provider: string, fields: { key: string; name?: string; address?: string; model?: string; options?: Record<string, boolean> }) =>
    call<AiKeyResult>("PUT", `/api/ai-settings/keys/${provider}`, fields),
  privateText: () => call<{ keepSecrets: boolean }>("GET", "/api/ai-settings/private-text"),
  savePrivateText: (keepSecrets: boolean) =>
    call<{ keepSecrets: boolean }>("PUT", "/api/ai-settings/private-text", { keepSecrets }),
  dictationEditing: () => call<DictationEditingResponse>("GET", "/api/ai-settings/dictation-editing"),
  saveDictationEditing: (settings: DictationEditingRequest) =>
    call<DictationEditingResponse>("PUT", "/api/ai-settings/dictation-editing", settings),
  // A provider's own switches, without touching its key.
  saveProviderOptions: (provider: string, options: Record<string, boolean>) =>
    call<AiSettingsView>("PUT", `/api/ai-settings/provider-options/${provider}`, { options }),
  testKey: (provider: string, model?: string) => {
    const body: AiTestKeyRequest | undefined = model ? { model } : undefined;
    return call<AiKeyResult>("POST", `/api/ai-settings/keys/${provider}/test`, body);
  },
  // One compatibility probe for a model gloss has not checked. The choice is
  // saved separately either way; the probe only reports Works or the reason.
  checkModel: (task: AiTask, provider: string, model: string, editing = false) =>
    call<AiKeyResult>("POST", "/api/ai-settings/check", { task, provider, model, ...(editing ? { editing } : {}) }),
  removeKey: (provider: string) => call<AiSettingsView>("DELETE", `/api/ai-settings/keys/${provider}`),
  // The languages writing checks cover, shared with the browser.
  checkLanguages: () => call<{ languages: string[] }>("GET", "/api/ai-settings/check-languages"),
  saveCheckLanguages: (languages: string[]) =>
    call<{ languages: string[] }>("PUT", "/api/ai-settings/check-languages", { languages }),
  // The dictionary, one list for this Mac and the browser.
  dictionary: () => call<DictionaryResponse>("GET", "/api/ai-settings/dictionary"),
  changeDictionary: (change: DictionaryRequest) =>
    call<DictionaryResponse>("POST", "/api/ai-settings/dictionary", change),
  // The models this Mac runs itself. Fails in an app without them.
  builtinModels: () => call<BuiltinModelsView>("GET", "/api/desktop/builtin-models"),
  builtinModelAction: (action: BuiltinModelAction) => call<unknown>("POST", "/api/desktop/builtin-models", action),
  // Opens the macOS folder panel. The app sends the path to the engine itself;
  // this page only gets the result, or null when the person cancels.
  chooseModelFolder: async (): Promise<ModelStorage | null> => {
    const text = await invoke<string | null>("choose_model_folder");
    return text === null ? null : (JSON.parse(text) as { storage: ModelStorage }).storage;
  },
  openKeyPage: (page: string) => invoke<boolean>("open_key_page", { page }),
};
