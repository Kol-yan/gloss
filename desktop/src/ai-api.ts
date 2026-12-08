import type { AiKeyResult, AiSettingsView, AiTask, AiTestKeyRequest, AiUsageView } from "../../src/shared/ai-settings";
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

export const aiApi = {
  load: () => call<AiSettingsView>("GET", "/api/ai-settings"),
  usage: () => call<AiUsageView>("GET", "/api/ai-settings/usage"),
  choose: (task: AiTask, primary: { provider: string; model: string }, backup: { provider: string; model: string } | null) =>
    call<AiSettingsView>("PUT", "/api/ai-settings/choice", { task, primary, backup }),
  addKey: (provider: string, fields: { key: string; name?: string; address?: string }) =>
    call<AiKeyResult>("PUT", `/api/ai-settings/keys/${provider}`, fields),
  testKey: (provider: string, model?: string) => {
    const body: AiTestKeyRequest | undefined = model ? { model } : undefined;
    return call<AiKeyResult>("POST", `/api/ai-settings/keys/${provider}/test`, body);
  },
  // One compatibility probe for a model gloss has not checked. The choice is
  // saved separately either way; the probe only reports Works or the reason.
  checkModel: (task: AiTask, provider: string, model: string) =>
    call<AiKeyResult>("POST", "/api/ai-settings/check", { task, provider, model }),
  removeKey: (provider: string) => call<AiSettingsView>("DELETE", `/api/ai-settings/keys/${provider}`),
  openKeyPage: (page: string) => invoke<boolean>("open_key_page", { page }),
};
