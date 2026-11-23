// Shapes the settings screen reads from /api/ai-settings. They carry no key.

export type AiTask = "dictation" | "writing" | "practice";
export type AiGroup = "Dictation" | "Text";

export interface AiChoice {
  provider: string;
  model: string;
}

export interface AiProviderView {
  id: string;
  name: string;
  group: AiGroup;
  recommended: boolean;
  // A few words shown next to the name; empty when there is nothing to say.
  phrase: string;
  tooltip: string;
  keyAdded: boolean;
  // Listed behind the "More" link instead of on the page.
  more: boolean;
  // The provider's page for creating a key, as host and path without a scheme.
  keyPage: string;
}

export interface AiModelView {
  provider: string;
  providerName: string;
  model: string;
  name: string;
  recommended: boolean;
  phrase: string;
  tooltip: string;
  // Shown as a small "Preview" chip.
  preview: boolean;
  // Only dictation models carry a mode.
  mode: "Live" | "After you stop" | null;
}

export interface AiTaskView {
  models: AiModelView[];
  selected: AiChoice | null;
  backup: AiChoice | null;
}

export interface AiSettingsView {
  providers: AiProviderView[];
  tasks: Record<AiTask, AiTaskView>;
}

export interface AiUsageRow {
  provider: string;
  providerName: string;
  // Sum of known request costs in micro-dollars; null when older totals lost them.
  costMicros: number | null;
  requests: number;
  priceUnknown: boolean;
  // Null when older rows recorded only whether a price was missing.
  unpricedRequests: number | null;
}

export interface AiUsageView {
  month: string;
  rows: AiUsageRow[];
}

export interface AiStoredKeyInfo {
  provider: string;
  label: string | null;
  address: string | null;
  models: string[];
  addedAt: string;
}

export type AiKeyResult = { ok: true; storedKey?: AiStoredKeyInfo } | { ok: false; message: string };

export interface AiTestKeyRequest {
  model?: string;
}
