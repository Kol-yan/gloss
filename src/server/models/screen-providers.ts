// Screen data is derived from the catalog so a model cannot appear here
// without sharing the provider and model facts the engine routes.
import type { AiGroup } from "@/shared/ai-settings";
import {
  MODEL_CATALOG,
  PROVIDER_CATALOG,
  getModelScreenInfo,
  type ModelTask,
  type ProviderDataPolicy,
  type ProviderOption,
} from "./catalog";

export interface ScreenProvider {
  id: string;
  name: string;
  group: AiGroup;
  visible: boolean;
  recommended: boolean;
  phrase: string;
  tooltip: string;
  keyPage: string;
  address: string;
  testPath: string;
  data: ProviderDataPolicy;
  options: readonly ProviderOption[];
}

export interface ScreenModel {
  provider: string;
  model: string;
  name: string;
  task: "dictation" | "writing" | "practice";
  recommended: boolean;
  phrase: string;
  preview: boolean;
  mode: "Live" | "After you stop" | null;
}

const screenTask = (task: ModelTask): ScreenModel["task"] =>
  task === "Dictation" ? "dictation" : task === "Writing" ? "writing" : "practice";

export const SCREEN_PROVIDERS: readonly ScreenProvider[] = PROVIDER_CATALOG.map((provider) => ({
  id: provider.id,
  name: provider.name,
  group: provider.group,
  visible: provider.screen.visible,
  recommended: provider.recommended,
  phrase: provider.screen.phrase,
  tooltip: provider.screen.tooltip,
  keyPage: provider.screen.keyPage,
  address: provider.baseUrl ?? "",
  testPath: provider.screen.testPath,
  data: provider.screen.data,
  options: provider.screen.options ?? [],
}));

export const SCREEN_MODELS: readonly ScreenModel[] = MODEL_CATALOG.flatMap((model) => {
  const info = getModelScreenInfo(model.provider, model.model);
  return model.tasks.map((task) => {
    const phrase = info.recommendations?.[task] ?? "";
    return {
      provider: model.provider,
      model: model.model,
      name: info.name,
      task: screenTask(task),
      recommended: model.recommended || phrase !== "",
      phrase,
      preview: info.preview ?? false,
      mode: task === "Dictation"
        ? model.features.includes("live") ? "Live"
          : model.features.includes("after-stop") ? "After you stop" : null
        : null,
    };
  });
});

export function screenProviderAddress(provider: string): string | undefined {
  return PROVIDER_CATALOG.find((item) => item.id === provider)?.baseUrl;
}

export function screenProviderTestPath(provider: string): string {
  return PROVIDER_CATALOG.find((item) => item.id === provider)?.screen.testPath ?? "/models";
}

export function isScreenProvider(provider: string): boolean {
  return PROVIDER_CATALOG.some((item) => item.id === provider);
}
