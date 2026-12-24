// Which connected providers get a per-provider model list for a task.
// The server files providers like Groq and OpenRouter under "Text" although
// they also serve speech models (OpenRouter docs, read 2026-12-10), so
// Dictation asks every connected provider except the custom endpoint and a
// local model (which have no speech support); the server keeps only speech models per task.
export interface LoadableProvider { id: string; keyAdded: boolean; group: string }

export function providersToLoad<T extends LoadableProvider>(providers: readonly T[], group: "Dictation" | "Text", taskId: string): T[] {
  return providers.filter((provider) => provider.keyAdded &&
    (taskId === "dictation" ? provider.id !== "custom" && provider.id !== "local" : provider.group === group));
}
