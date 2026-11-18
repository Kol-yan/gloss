// Roles keep their output contract; task selection supplies the model.
import type { ModelTier } from "./access";

export const PROOFREAD_ROLE = { tier: "fast", maxTokens: 4096, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const DETECT_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};

export const LEARNING_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const BUILD_PRACTICE_ROLE = { tier: "fast", maxTokens: 4096, temperature: 0.7 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const PRACTICE_GENERATION_ROLE = { tier: "fast", maxTokens: 4096, temperature: 0.2 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const PRACTICE_QUALITY_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const PRACTICE_TRANSLATION_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const WORD_MEANING_ROLE = { tier: "fast", maxTokens: 2048, temperature: 0 } as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
// Dictation cleanup uses the Writing task and retains its latency-sensitive
// model eligibility rule.
export const DICTATION_CLEANUP_ROLE = {
  tier: "fast",
  maxTokens: 2048,
  temperature: 0,
} as const satisfies {
  tier: ModelTier;
  maxTokens: number;
  temperature: number;
};
export const EVALUATE_ATTEMPT_ROLE = {
  tier: "smart",
  maxTokens: 4096,
  reasoningEffort: "low",
  temperature: 0,
} as const satisfies { tier: ModelTier; maxTokens: number; reasoningEffort: string; temperature: number };

export const PRACTICE_OUTPUT_ROLE = {
  tier: "smart",
  maxTokens: 4096,
  reasoningEffort: "low",
  temperature: 0,
} as const satisfies { tier: ModelTier; maxTokens: number; reasoningEffort: string; temperature: number };

export type ModelTask = "dictation" | "writing" | "practice";

export const ROLE_DEFAULT_TASK: Readonly<Record<string, ModelTask>> = Object.freeze({
  proofread: "writing",
  detect: "writing",
  learning: "writing",
  build_practice: "practice",
  practice_pool: "practice",
  practice_quality: "practice",
  practice_translation: "practice",
  word_meaning: "writing",
  evaluate_attempt: "practice",
  practice_output: "practice",
  dictation_cleanup: "writing",
  dictation_asr: "dictation",
  dictation_stream_asr: "dictation",
  practice_speech: "dictation",
});

export function defaultTaskForRole(role: string): ModelTask {
  return ROLE_DEFAULT_TASK[role] ?? "writing";
}
