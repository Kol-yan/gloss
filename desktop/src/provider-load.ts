// Which connected providers get a per-provider model list for a task: the ones
// that serve its kind of work, which is what the icons promise.
import { providerKinds, type AiProviderView } from "../../src/shared/ai-settings";

export type LoadableProvider = Pick<AiProviderView, "id" | "keyAdded" | "kinds" | "serves">;

export function providersToLoad<T extends LoadableProvider>(providers: readonly T[], taskId: string): T[] {
  const kind = taskId === "dictation" ? "Dictation" : "Text";
  return providers.filter((provider) => provider.keyAdded && providerKinds(provider).includes(kind));
}
