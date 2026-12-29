// What a person sees of a local model: the Mac app's settings window and the
// website's Settings page of one's own server.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ServerKeysPanel } from "@/components/provider-access";
import { CheckBar } from "@/features/editor/check-bar";
import { LocalModelView, type LocalModelViewProps } from "@/features/settings/local-model";
import { SCREEN_PROVIDERS } from "@/server/models/screen-providers";
import type { AiModelView, AiProviderView, AiSettingsView } from "@/shared/ai-settings";
import { LOCAL_PROBLEM_MESSAGES } from "@/shared/local-model-copy";
import { renderAddKey, renderModels, renderProviders } from "../desktop/src/ai-view";
import { renderProviderWindow } from "../desktop/src/provider-rows";
import { providersToLoad } from "../desktop/src/provider-load";

const ADDRESSES = [
  { name: "Ollama", address: "http://127.0.0.1:11434/v1" }, { name: "LM Studio", address: "http://127.0.0.1:1234/v1" },
];
const provider = (keyAdded: boolean): AiProviderView => ({
  id: "local", name: "Local model", group: "Text", recommended: false, serves: "Text", phrase: "Ollama, LM Studio",
  tooltip: "On your own computer.", keyAdded, more: true, keyPage: "", addresses: ADDRESSES,
  ...(keyAdded ? { address: ADDRESSES[1]!.address } : {}),
});
const row = (model: string): AiModelView => ({
  provider: "local", providerName: "Local model", model, name: model, recommended: false, phrase: "", tooltip: "", preview: false, mode: null,
});
const view = (keyAdded: boolean, answers = true): AiSettingsView => {
  const models = keyAdded ? [row("gemma4:12b"), row("qwen4:8b")] : [];
  const task = (model: string) => ({ models, fallbackModels: [], selected: keyAdded ? { provider: "local", model } : null, backup: null });
  return { providers: [provider(keyAdded)], tasks: {
    dictation: { models: [], fallbackModels: [], selected: null, backup: null }, writing: task("gemma4:12b"), practice: task("qwen4:8b"),
    ...(answers ? { answers: task("qwen4:8b") } : {}),
  } };
};

describe("a local model in the Mac app", () => {
  it("is listed behind More until it is connected, then on the page without key wording", () => {
    const more = renderProviderWindow(view(false).providers, { from: "providers" });
    expect(more).toContain("Local model");
    expect(more.indexOf("Your own server")).toBeLessThan(more.indexOf("Local model"));
    const connected = renderProviders(view(true), { menu: "local", notes: {} });
    expect(connected).toContain("Connected");
    expect(connected).toContain(">Edit</button>");
    expect(connected).not.toMatch(/Key added|Replace key/);
  });

  it("fills in the Ollama address, offers LM Studio and marks the other fields optional", () => {
    const html = renderAddKey(provider(false), { provider: "local", error: null, busy: false });
    expect(html).toContain('value="http://127.0.0.1:11434/v1"');
    expect(html).toMatch(/data-address="http:\/\/127\.0\.0\.1:11434\/v1" aria-pressed="true">Ollama/);
    expect(html).toMatch(/data-address="http:\/\/127\.0\.0\.1:1234\/v1" aria-pressed="false">LM Studio/);
    expect(html).toContain("Model name, optional");
    expect(html).toContain("Key, optional");
    // The saved address comes back on Edit; what was typed stays after a refusal.
    expect(renderAddKey(provider(true), { provider: "local", error: null, busy: false })).toContain(`name="address" inputmode="url" value="${ADDRESSES[1]!.address}"`);
    const refused = renderAddKey(provider(false), { provider: "local", error: "No <answer>", busy: false, address: "http://10.0.0.5:1234/v1", model: "own" });
    expect(refused).toContain('value="http://10.0.0.5:1234/v1"');
    expect(refused).toContain('value="own"');
    expect(refused).toContain("No &lt;answer&gt;");
  });

  it("has its own tab for checking answers, unless the server is older", () => {
    expect(renderModels(view(true), "answers")).toContain('aria-label="Answers model"');
    const old = renderModels(view(true, false), "answers");
    expect(old).not.toContain(">Answers<");
    expect(old).toContain('aria-label="Practice model"');
  });

  it("never offers a local model for dictation", () => {
    expect(providersToLoad(view(true).providers, "dictation")).toEqual([]);
    expect(providersToLoad(view(true).providers, "answers").map((item) => item.id)).toEqual(["local"]);
  });

  it("can keep every listed provider in the Keychain", () => {
    const rust = readFileSync("desktop/src-tauri/src/provider_keys.rs", "utf8");
    const known = [...rust.match(/const PROVIDERS: &\[&str\] = &\[([\s\S]*?)\];/)![1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
    expect([...known].sort()).toEqual([...new Set([...SCREEN_PROVIDERS.map((item) => item.id), "custom", "local"])].sort());
  });
});

describe("a local model on one's own server", () => {
  const props = (connected: boolean, extra: Partial<LocalModelViewProps> = {}): LocalModelViewProps => ({
    view: view(connected), provider: provider(connected), message: null, busy: null, editing: false,
    onEdit: () => undefined, onConnect: () => undefined, onTest: () => undefined, onRemove: () => undefined, onChoose: () => undefined, ...extra,
  });
  const html = (value: LocalModelViewProps) => renderToStaticMarkup(createElement(LocalModelView, value));

  it("stays folded until it is wanted and offers only the addresses the server allows", () => {
    const page = html(props(false));
    expect(page).toMatch(/^<details(?![^>]*open)/);
    for (const { address } of ADDRESSES) expect(page).toContain(`value="${address}"`);
    expect(page).not.toContain('type="url"');
  });

  it("has a separate choice for each of the three jobs", () => {
    const page = html(props(true));
    for (const label of ["Checking your text", "Preparing practice", "Checking your answers"]) expect(page).toContain(label);
    expect(page.match(/<select/g)).toHaveLength(3);
  });

  it("says what happened and that local checks still work", () => {
    const bar = (localModelNote: string | null) => renderToStaticMarkup(createElement(CheckBar, {
      status: "failed", checksLeft: null, textIsEmpty: false, length: 5, suggestionCount: 0,
      onCheck: () => undefined, onOpenSheet: () => undefined, localModelNote,
    }));
    expect(bar(LOCAL_PROBLEM_MESSAGES.offline)).toContain("Start Ollama or LM Studio, then try again. Checks on this device still work.");
    expect(bar(null)).toContain("We couldn&#x27;t check your text just now.");
  });

  it("does not send a person on their own server to the Mac app", () => {
    const task = { ready: true, provider: "local", model: "gemma4:12b", reason: null };
    const panel = (localDesktop: boolean) => renderToStaticMarkup(createElement(ServerKeysPanel, { aiTasks: { writing: task, practice: task }, localDesktop }));
    expect(panel(false)).toContain("You are using a local model.");
    expect(panel(false)).not.toContain("gloss://");
    expect(panel(true)).toContain("gloss://settings/providers");
  });
});
